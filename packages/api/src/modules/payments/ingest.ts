import { paymentEvent } from "@flowless/db/schema/payments";
import { PAYMENT_CHANNELS, type PaymentState } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { accountByNumber, accountCandidates, type AccountCandidate } from "../accounts";
import { originalByReference, paymentByAlias, recordAliases, suspectedStkDuplicate } from "./aliases";
import { resolveClaimsOnArrival } from "./claims";
import { paymentRecorded } from "./events";
import { postMatched, type PostOutcome } from "./post";
import { raiseUnmatched } from "./suspense";
import { latestTransition, lockPayment, moveTo, type EventRow } from "./store";

/*
 * `ingestPayment`: the one way a payment enters (P-01 to P-05), published for the provider
 * adapters, statement import and cashiers that come later. It records the raw event
 * immutably (P-02), turns a repeat of a (channel, provider reference) into a `duplicate`
 * row that is never posted, matches on the account number alone (P-03) and, when matched,
 * posts through Billing. Phone and name candidates are returned for staff and never applied.
 * Calling it again with the same reference is safe.
 */

export const ingestInputSchema = z.object({
  channel: z.enum(PAYMENT_CHANNELS),
  providerReference: z.string().trim().min(1).max(200),
  /** Integer minor units. */
  amount: z.bigint().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** What the payer typed as the account (M-Pesa BillRefNumber). */
  accountReference: z.string().trim().max(100).nullish(),
  payerPhone: z.string().trim().max(40).nullish(),
  payerName: z.string().trim().max(200).nullish(),
  /** An Accounts application this payment is for; set by the adapter that knows, never guessed. */
  applicationId: z.uuid().nullish(),
  /** The provider's payload exactly as received. */
  payload: z.unknown().default({}),
  occurredAt: z.date().optional(),
  /** `initiated` or `pending` for a push awaiting the customer; default `received`. */
  state: z.enum(["initiated", "pending", "received"]).default("received"),
  /** Other references the provider reports this payment under (the M-Pesa receipt number of an STK push). */
  aliasReferences: z.array(z.string().trim().min(1).max(200)).max(5).optional(),
  /** How a push was completed; polling is remembered so a later C2B confirmation of the same money can be held. */
  via: z.enum(["callback", "polling", "statement"]).optional(),
});
export type IngestInput = z.input<typeof ingestInputSchema>;

export interface IngestResult {
  eventId: string;
  outcome: "recorded" | "duplicate" | "advanced";
  state: PaymentState;
  accountId: string | null;
  /** Set when the payment was matched and an attempt to post it was made. */
  posting: PostOutcome | null;
  /** For staff to look at when unmatched. Never applied. */
  candidates: AccountCandidate[];
  duplicateOfEventId: string | null;
}

async function matchAndPost(env: ActionEnv, event: EventRow, accountReference: string | null | undefined, hold?: string): Promise<Omit<IngestResult, "outcome" | "duplicateOfEventId">> {
  if (hold) {
    await moveTo(env, event, "unmatched", { reason: hold, detail: { held: true, accountReference: accountReference ?? null } });
    await raiseUnmatched(env, event, hold);
    const candidates = await accountCandidates(env.tx, { phone: event.payerPhone, name: event.payerName });
    return { eventId: event.id, state: "unmatched", accountId: null, posting: null, candidates };
  }
  const found = accountReference ? await accountByNumber(env.tx, accountReference) : null;
  if (!found) {
    await moveTo(env, event, "unmatched", {
      reason: accountReference ? `No account has the number ${accountReference}` : "The payment carries no account number",
      detail: { accountReference: accountReference ?? null },
    });
    await raiseUnmatched(env, event, accountReference ? `No account has the number ${accountReference}` : "The payment carries no account number");
    const candidates = await accountCandidates(env.tx, { phone: event.payerPhone, name: event.payerName });
    return { eventId: event.id, state: "unmatched", accountId: null, posting: null, candidates };
  }
  await moveTo(env, event, "matched", { accountId: found.accountId, reason: `Account number ${found.number}`, detail: { accountReference } });
  const posting = await postMatched(env, event.id);
  return { eventId: event.id, state: posting.posted ? "allocated" : "matched", accountId: found.accountId, posting, candidates: [] };
}

export async function ingestPayment(env: ActionEnv, rawInput: IngestInput): Promise<IngestResult> {
  const input = ingestInputSchema.parse(rawInput);
  const { tx, organizationId } = env;
  await lockPayment(tx, `${organizationId}:${input.channel}:${input.providerReference}`);

  const [direct] = await tx
    .select()
    .from(paymentEvent)
    .where(and(eq(paymentEvent.channel, input.channel), eq(paymentEvent.providerReference, input.providerReference), isNull(paymentEvent.duplicateOfEventId)));
  // A reference that is another name for a payment we hold (an STK receipt number arriving as a C2B confirmation) is a repeat of it.
  const original = direct ?? (await paymentByAlias(tx, input.providerReference));

  if (original) {
    const last = await latestTransition(tx, original.id);
    // The callback for a push we sent: the same reference moving on, not a repeat.
    if (direct && (last?.toState === "initiated" || last?.toState === "pending") && input.state === "received") {
      if (original.amount !== input.amount || original.currency !== input.currency) {
        throw new TRPCError({ code: "CONFLICT", message: "The amount or currency differs from the payment initiated under that reference" });
      }
      // The same money already arrived under the receipt number (the C2B confirmation came first): settle the push, never post twice.
      for (const alias of input.aliasReferences ?? []) {
        const settled = await originalByReference(tx, alias);
        if (settled && settled.id !== original.id) {
          await moveTo(env, original, "failed", {
            reason: `Settled as ${settled.channel} payment ${settled.providerReference}`,
            detail: { settledByEventId: settled.id, receiptNumber: alias, payload: input.payload },
          });
          return { eventId: original.id, outcome: "duplicate", state: "failed", accountId: null, posting: null, candidates: [], duplicateOfEventId: settled.id };
        }
      }
      await moveTo(env, original, "received", { reason: "Provider confirmed", detail: { payload: input.payload, ...(input.via ? { via: input.via } : {}) } });
      await recordAliases(tx, organizationId, original.id, input.aliasReferences);
      const matched = await matchAndPost(env, original, input.accountReference ?? original.accountReference);
      await resolveClaimsOnArrival(env, original, matched.accountId);
      return { ...matched, outcome: "advanced", duplicateOfEventId: null };
    }
    // A late callback for a payment already completed (by polling, say) still teaches us its receipt number.
    if (direct) await recordAliases(tx, organizationId, original.id, input.aliasReferences);
    // A repeat: kept as its own raw event, flagged, never posted (P-02).
    const [repeat] = await tx
      .insert(paymentEvent)
      .values({
        organizationId,
        channel: input.channel,
        providerReference: input.providerReference,
        amount: input.amount,
        currency: input.currency,
        accountReference: input.accountReference ?? null,
        payerPhone: input.payerPhone ?? null,
        payerName: input.payerName ?? null,
        applicationId: input.applicationId ?? null,
        payload: input.payload,
        occurredAt: input.occurredAt ?? new Date(),
        duplicateOfEventId: original.id,
      })
      .returning();
    const sameDetails = original.amount === input.amount && original.currency === input.currency;
    await moveTo(env, repeat!, "duplicate", {
      reason: sameDetails ? `Repeat of payment ${original.id}` : `Repeat of payment ${original.id} with a different amount or currency`,
      detail: { duplicateOfEventId: original.id, originalState: last?.toState ?? null, sameDetails },
    });
    await env.publish(paymentRecorded, recorded(repeat!, "duplicate"));
    return { eventId: repeat!.id, outcome: "duplicate", state: "duplicate", accountId: null, posting: null, candidates: [], duplicateOfEventId: original.id };
  }

  const [event] = await tx
    .insert(paymentEvent)
    .values({
      organizationId,
      channel: input.channel,
      providerReference: input.providerReference,
      amount: input.amount,
      currency: input.currency,
      accountReference: input.accountReference ?? null,
      payerPhone: input.payerPhone ?? null,
      payerName: input.payerName ?? null,
      applicationId: input.applicationId ?? null,
      payload: input.payload,
      occurredAt: input.occurredAt ?? new Date(),
    })
    .returning();
  await moveTo(env, event!, input.state, { reason: "Payment event recorded" });
  await env.publish(paymentRecorded, recorded(event!, input.state));
  if (input.state !== "received") {
    return { eventId: event!.id, outcome: "recorded", state: input.state, accountId: null, posting: null, candidates: [], duplicateOfEventId: null };
  }
  const suspect = await suspectedStkDuplicate(tx, organizationId, event!);
  const matched = await matchAndPost(
    env,
    event!,
    input.accountReference,
    suspect ? `Possible repeat of M-Pesa push payment ${suspect.providerReference} (same amount and account within 24 hours, completed by polling): assign or reject` : undefined,
  );
  await resolveClaimsOnArrival(env, event!, matched.accountId);
  return { ...matched, outcome: "recorded", duplicateOfEventId: null };
}

function recorded(event: EventRow, state: PaymentState) {
  return {
    paymentEventId: event.id,
    channel: event.channel,
    providerReference: event.providerReference,
    amount: event.amount.toString(),
    currency: event.currency,
    state,
    occurredAt: event.occurredAt.toISOString(),
    duplicateOfEventId: event.duplicateOfEventId,
  };
}
