import type { StaffDirectory } from "@flowless/auth";
import type { AuditSource, Database } from "@flowless/db";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "./root";
import type { Session } from "./trpc";

/**
 * A Fetch API handler for the app router, so apps never import @trpc/server.
 * `getDb` is called per request, letting the app create its pool lazily; `getSession`
 * resolves the Better Auth session from the request headers (K-03).
 */
export function createTrpcHandler(options: {
  endpoint: string;
  getDb: () => Database;
  getSession: (headers: Headers) => Promise<Session | null>;
  getStaff?: () => StaffDirectory;
}) {
  return (req: Request) =>
    fetchRequestHandler({
      endpoint: options.endpoint,
      req,
      router: appRouter,
      createContext: async () => ({
        db: options.getDb(),
        session: await options.getSession(req.headers),
        source: sourceOf(req.headers),
        staff: options.getStaff?.(),
        customerToken: customerTokenOf(req.headers),
        clientIp: clientIpOf(req.headers),
      }),
    });
}

/** The cookie that carries a portal customer's session token (U-01). The web app sets it: HttpOnly, Secure, SameSite=Lax. */
export const PORTAL_COOKIE = "flowless_portal";

/** The portal session token: the portal cookie, else `Authorization: Bearer pls_...`. Never a staff credential. */
export function customerTokenOf(headers: Headers): string | null {
  const bearer = headers.get("authorization")?.match(/^Bearer (pls_\S+)$/)?.[1];
  if (bearer) return bearer;
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === PORTAL_COOKIE && value.length) return decodeURIComponent(value.join("="));
  }
  return null;
}

/** The client address the edge reports (the first `x-forwarded-for`, else `x-real-ip`). Trustworthy only behind a proxy that sets it. */
export function clientIpOf(headers: Headers): string | null {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || null;
}

/** Clients name themselves in `x-flowless-client`; anything else is a direct API call. */
function sourceOf(headers: Headers): AuditSource {
  const client = headers.get("x-flowless-client");
  return client === "web" || client === "mobile" ? client : "api";
}
