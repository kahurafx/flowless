import type { Database } from "@flowless/db";
import { TRPCError } from "@trpc/server";
import { authenticateApiKey } from "../kernel/api-keys";
import { createCaller } from "../root";
import type { RateLimiter } from "./rate-limit";

/*
 * The public HTTP API (K-11), framework-free so it is tested without Next: `apps/web` has one
 * catch-all route handler under /api/v1 that passes the request in. Thin by design: after the
 * key is authenticated and rate-limited, each route calls the existing tRPC procedure
 * in-process (`createCaller`) with a session the kernel recognises as an API key, so the
 * module's licence check, the key's permissions, the creator's scope and RLS apply exactly as
 * for staff. Read-only for now; the key can never call a mutation (`tenantProcedure`).
 *
 * Responses are JSON: `{ data }` for one, `{ data: [...], next }` for a list (`next` is the
 * cursor to send back, or null). Money is a string of minor units, instants are ISO strings.
 * Errors are `{ error: { code, message } }`; 401 for any bad key (unknown, wrong, revoked,
 * expired), 429 with Retry-After over the limit, 503 with Retry-After if the limiter is down.
 */

export interface PublicApiRequest {
  method: string;
  /** Path segments after /api/v1. */
  path: string[];
  query: URLSearchParams;
  authorization: string | null;
}

export interface PublicApiResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PublicApiDeps {
  db: Database;
  limiter: RateLimiter;
  now?: () => Date;
}

const json = (value: unknown) =>
  JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v instanceof Date ? v.toISOString() : v));

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): PublicApiResponse => ({
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  body: json(body),
});
const fail = (status: number, code: string, message: string, headers?: Record<string, string>) => reply(status, { error: { code, message } }, headers);

const STATUS: Partial<Record<TRPCError["code"], number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  TOO_MANY_REQUESTS: 429,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Caller = ReturnType<typeof createCaller>;
type Q = URLSearchParams;
const opt = (q: Q, name: string) => q.get(name) ?? undefined;
const optInt = (q: Q, name: string) => {
  const v = q.get(name);
  if (v === null) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new TRPCError({ code: "BAD_REQUEST", message: `${name} must be a whole number` });
  return n;
};
const optDate = (q: Q, name: string) => {
  const v = q.get(name);
  if (v === null) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new TRPCError({ code: "BAD_REQUEST", message: `${name} must be an ISO date` });
  return d;
};
const list = (q: Q, name: string) => q.getAll(name).flatMap((v) => v.split(",")).filter(Boolean);
/** Drops undefined so optional inputs are left out rather than sent as undefined. */
const clean = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const id = (value: string | undefined) => {
  if (!value || !UUID.test(value)) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
  return value;
};

interface Route {
  /** Path pattern: ":id" matches one segment. */
  pattern: string;
  run(caller: Caller, params: Record<string, string>, q: Q): Promise<{ data: unknown; next?: string | null }>;
}

const ROUTES: Route[] = [
  {
    pattern: "accounts",
    async run(c, _p, q) {
      const limit = optInt(q, "limit") ?? 50;
      const rows = await c.accounts.list(
        clean({
          limit,
          after: opt(q, "after"),
          customerId: opt(q, "customer_id"),
          commercialStatus: opt(q, "commercial_status") as never,
          serviceStatus: opt(q, "service_status") as never,
        }),
      );
      return { data: rows, next: rows.length === limit ? (rows.at(-1)?.number ?? null) : null };
    },
  },
  {
    pattern: "accounts/:id",
    async run(c, p) {
      const ref = p.id!;
      return { data: await c.accounts.get(UUID.test(ref) ? { id: ref } : { number: ref }) };
    },
  },
  {
    pattern: "accounts/:id/invoices",
    async run(c, p, q) {
      const limit = optInt(q, "limit") ?? 50;
      const rows = await c.billing.documents.list(clean({ accountId: id(p.id), kind: "invoice" as const, limit, before: optDate(q, "before") }));
      return { data: rows, next: rows.length === limit ? (rows.at(-1)?.createdAt?.toISOString() ?? null) : null };
    },
  },
  {
    pattern: "accounts/:id/balance",
    async run(c, p, q) {
      return { data: await c.billing.balance(clean({ accountId: id(p.id), asOf: opt(q, "as_of") })) };
    },
  },
  {
    pattern: "payments",
    async run(c, _p, q) {
      const page = await c.payments.queue(
        clean({
          limit: optInt(q, "limit") ?? 50,
          cursor: opt(q, "cursor"),
          states: list(q, "state").length ? (list(q, "state") as never) : undefined,
          channels: list(q, "channel").length ? (list(q, "channel") as never) : undefined,
          accountId: opt(q, "account_id"),
          from: optDate(q, "from"),
          to: optDate(q, "to"),
        }),
      );
      return { data: page.items, next: page.nextCursor };
    },
  },
  {
    pattern: "payments/:id",
    async run(c, p) {
      return { data: await c.payments.get({ paymentEventId: id(p.id) }) };
    },
  },
];

function match(path: string[]): { route: Route; params: Record<string, string> } | null {
  for (const route of ROUTES) {
    const parts = route.pattern.split("/");
    if (parts.length !== path.length) continue;
    const params: Record<string, string> = {};
    if (parts.every((part, i) => (part.startsWith(":") ? ((params[part.slice(1)] = path[i]!), true) : part === path[i]))) return { route, params };
  }
  return null;
}

export async function handlePublicApi(req: PublicApiRequest, deps: PublicApiDeps): Promise<PublicApiResponse> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.authorization ?? "")?.[1];
  const bad = () => fail(401, "invalid_api_key", "Send a valid API key as Authorization: Bearer <key>", { "WWW-Authenticate": "Bearer" });
  if (!bearer) return bad();
  if (req.method !== "GET") return fail(405, "method_not_allowed", "The API is read-only for now", { Allow: "GET" });

  let key;
  try {
    key = await authenticateApiKey(deps.db, bearer, deps.now?.());
  } catch {
    return fail(503, "unavailable", "Try again shortly", { "Retry-After": "5" });
  }
  if (!key) return bad();

  let limit;
  try {
    limit = await deps.limiter.hit(key.keyId, key.rateLimitPerMinute, deps.now?.().getTime());
  } catch {
    // Fail closed: unmetered traffic is worse than a brief refusal.
    return fail(503, "rate_limiter_unavailable", "Try again shortly", { "Retry-After": "5" });
  }
  const limitHeaders = { "X-RateLimit-Limit": String(limit.limit), "X-RateLimit-Remaining": String(limit.remaining) };
  if (!limit.allowed) {
    return fail(429, "rate_limited", "Too many requests", { ...limitHeaders, "Retry-After": String(limit.retryAfterSeconds) });
  }

  const found = match(req.path);
  if (!found) return fail(404, "not_found", "Not found", limitHeaders);
  try {
    const caller = createCaller({ db: deps.db, session: key.session, source: "api" });
    const { data, next } = await found.route.run(caller, found.params, req.query);
    return reply(200, next === undefined ? { data } : { data, next }, limitHeaders);
  } catch (error) {
    if (error instanceof TRPCError) {
      const status = STATUS[error.code];
      if (status) {
        // Zod messages from input validation are long JSON; keep the answer short.
        const message = error.code === "BAD_REQUEST" && error.message.startsWith("[") ? "Invalid parameters" : error.message;
        return fail(status, error.code.toLowerCase(), message, limitHeaders);
      }
    }
    return fail(500, "internal_error", "Something went wrong", limitHeaders);
  }
}
