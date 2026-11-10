import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { accountByNumber } from "../accounts";
import { callbackToken, loadCredentials } from "./credentials";
import { ingestPayment, type IngestResult } from "./ingest";
import { getHttp, adapters } from "./providers";

export const stkInputSchema = z.object({
  /** The account being paid; the only thing the payment will be matched on (P-03). */
  accountReference: z.string().trim().min(1).max(100),
  phone: z.string().trim().min(9).max(20),
  /** Integer minor units; M-Pesa takes whole shillings. */
  amount: z.bigint().positive(),
});
export type StkInput = z.infer<typeof stkInputSchema>;

const publicBaseUrl = () => (process.env.PAYMENTS_CALLBACK_BASE_URL ?? process.env.BETTER_AUTH_URL ?? "http://localhost:3000").replace(/\/$/, "");

/**
 * Starts an M-Pesa STK push (P-01) for an existing account and records the payment as `pending`
 * under the provider's CheckoutRequestID. The customer's approval arrives later through the
 * callback, which moves it to `received` (or `failed`). Nothing is recorded when M-Pesa refuses.
 * The provider call has a timeout and is never retried: a repeat could prompt the customer twice.
 */
export async function initiateStkPush(env: ActionEnv, rawInput: StkInput): Promise<IngestResult> {
  const input = stkInputSchema.parse(rawInput);
  const loaded = await loadCredentials(env.tx, env.organizationId, "mpesa");
  if (!loaded || !loaded.enabled) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "M-Pesa is not configured for this organization" });
  const account = await accountByNumber(env.tx, input.accountReference);
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: `No account has the number ${input.accountReference}` });

  const adapter = adapters.mpesa;
  let push;
  try {
    push = await adapter.initiatePush!(getHttp(), loaded.credentials, {
      amount: input.amount,
      currency: loaded.credentials.currency,
      phone: input.phone,
      accountReference: account.number,
      description: "Water bill",
      callbackUrl: `${publicBaseUrl()}/api/payments/mpesa/${callbackToken(env.organizationId, loaded.callbackSecret)}/stk`,
      now: new Date(),
    });
  } catch (error) {
    throw new TRPCError({ code: "BAD_GATEWAY", message: error instanceof Error ? error.message : "M-Pesa did not accept the push" });
  }
  return ingestPayment(env, {
    channel: push.channel,
    providerReference: push.providerReference,
    amount: input.amount,
    currency: loaded.credentials.currency,
    accountReference: account.number,
    payerPhone: input.phone,
    payload: { initiated: push.detail },
    state: "pending",
  });
}
