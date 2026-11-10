import { withTenant, type Database } from "@flowless/db";
import { callbackInbox } from "@flowless/db/schema/payments";
import { createHash } from "node:crypto";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { enqueueJob } from "../../kernel/jobs";
import { accountByNumber } from "../accounts";
import { loadCredentials, splitCallbackToken } from "./credentials";
import { processCallbackJob } from "./process-callback";
import { adapterFor } from "./providers";
import { safeEqual } from "./providers/util";

/*
 * What an HTTP route handler does with a provider callback (NF-20): authenticate it, store the
 * raw body in the inbox, queue a job, answer. It never posts a payment and never reads more than
 * it needs, so it answers fast and a slow ledger cannot lose a callback. The one other thing it
 * may do is M-Pesa validation, which needs a yes or no now: a single read of the account number.
 * Authentication is the secret in the URL (`/api/payments/<provider>/<organization id>.<secret>/<kind>`)
 * compared in constant time, then the adapter's signature check where the provider signs.
 * A failure of ours answers 503 so the provider retries.
 */

export interface CallbackInput {
  provider: string;
  token: string;
  kind: string;
  rawBody: string;
  headers: Readonly<Record<string, string>>;
  now?: Date;
}

export interface CallbackResponse {
  status: number;
  body: unknown;
}

const UNAUTHORIZED: CallbackResponse = { status: 401, body: { error: "unauthorized" } };

export async function receiveCallback(db: Database, input: CallbackInput): Promise<CallbackResponse> {
  const adapter = adapterFor(input.provider);
  if (!adapter || !adapter.callbackKinds.includes(input.kind)) return { status: 404, body: { error: "not found" } };
  const token = splitCallbackToken(input.token);
  if (!token) return UNAUTHORIZED;
  const headers = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const request = { kind: input.kind, rawBody: input.rawBody, headers, now: input.now ?? new Date() };

  try {
    return await withTenant(db, token.organizationId, async (tx): Promise<CallbackResponse> => {
      // Every refusal is the same 401, so a caller cannot tell an unknown organization from a wrong secret.
      if (!(await loadEntitlements(tx)).includes("payments")) return UNAUTHORIZED;
      const loaded = await loadCredentials(tx, token.organizationId, input.provider as never);
      if (!loaded || !loaded.enabled || !safeEqual(loaded.callbackSecret, token.secret)) return UNAUTHORIZED;
      if (!adapter.verify(loaded.credentials, request)) return UNAUTHORIZED;

      if (input.kind === "validation" && adapter.readValidation) {
        const { accountReference, enabled } = adapter.readValidation(loaded.credentials, request);
        const ok = !enabled || (accountReference ? (await accountByNumber(tx, accountReference)) !== null : false);
        return adapter.acknowledge(input.kind, ok ? "accepted" : "rejected");
      }

      const dedupeKey = adapter.dedupeKey(request) ?? `sha256:${createHash("sha256").update(input.rawBody).digest("hex")}`;
      const [stored] = await tx
        .insert(callbackInbox)
        .values({ organizationId: token.organizationId, provider: adapter.provider, kind: input.kind, dedupeKey, rawBody: input.rawBody })
        .onConflictDoNothing()
        .returning({ id: callbackInbox.id });
      // A repeat of a callback already stored is acknowledged and not stored or queued again.
      if (stored) await enqueueJob(tx, token.organizationId, processCallbackJob, { inboxId: stored.id }, { idempotencyKey: `payments.callback:${stored.id}` });
      return adapter.acknowledge(input.kind, "accepted");
    });
  } catch (error) {
    console.error(JSON.stringify({ msg: "payment callback not stored", provider: input.provider, error: error instanceof Error ? error.message : String(error) }));
    return { status: 503, body: { error: "try again" } };
  }
}
