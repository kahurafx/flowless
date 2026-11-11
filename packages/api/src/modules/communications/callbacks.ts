import { withTenant, type Database } from "@flowless/db";
import { smsCallbackInbox } from "@flowless/db/schema/communications";
import { createHash } from "node:crypto";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { enqueueJob } from "../../kernel/jobs";
import { loadCredentials, splitCallbackToken } from "./credentials";
import { processReceiptJob } from "./jobs";
import { adapterFor } from "./providers";
import { safeEqual } from "./providers/util";

/*
 * What an HTTP route handler does with an SMS delivery report (N-02, NF-20): authenticate it,
 * store the raw body in the inbox, queue a job, answer. It never changes a message itself, so it
 * answers fast. Authentication is the secret in the URL
 * (`/api/communications/<provider>/<organization id>.<secret>/delivery`) compared in constant
 * time, then the adapter's own check where the provider signs. Every refusal is the same 401. A
 * failure of ours answers 503 so the provider retries.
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
      if (!(await loadEntitlements(tx)).includes("communications")) return UNAUTHORIZED;
      const loaded = await loadCredentials(tx, token.organizationId, adapter.provider);
      if (!loaded || !loaded.enabled || !safeEqual(loaded.callbackSecret, token.secret)) return UNAUTHORIZED;
      if (!adapter.verify(loaded.credentials, request)) return UNAUTHORIZED;

      const dedupeKey = `sha256:${createHash("sha256").update(input.rawBody).digest("hex")}`;
      const [stored] = await tx
        .insert(smsCallbackInbox)
        .values({ organizationId: token.organizationId, provider: adapter.provider, kind: input.kind, dedupeKey, rawBody: input.rawBody })
        .onConflictDoNothing()
        .returning({ id: smsCallbackInbox.id });
      // A repeat of a report already stored is acknowledged and not stored or queued again.
      if (stored) await enqueueJob(tx, token.organizationId, processReceiptJob, { inboxId: stored.id }, { idempotencyKey: `communications.receipt:${stored.id}` });
      return adapter.acknowledge("accepted");
    });
  } catch (error) {
    console.error(JSON.stringify({ msg: "sms delivery report not stored", provider: input.provider, error: error instanceof Error ? error.message : String(error) }));
    return { status: 503, body: { error: "try again" } };
  }
}
