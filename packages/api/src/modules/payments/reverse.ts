import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { reversePayment } from "../billing";
import { resolveByDedupeKey } from "../../kernel/exception-store";
import { unmatchedKey } from "./suspense";
import { eventById, latestTransition, lockPayment, moveTo } from "./store";

/*
 * Reversing a payment (P-05 `reversed`): Billing posts the mirror entry and mirror allocations
 * (never an UPDATE of posted money); the state log gets a `reversed` row. A payment that was
 * never posted (matched or unmatched) is only marked reversed. Safe to repeat.
 */

export const reverseInputSchema = z.object({ paymentEventId: z.uuid(), reason: z.string().trim().min(1).max(500) });

export async function reversePaymentEvent(env: ActionEnv, input: z.infer<typeof reverseInputSchema>): Promise<{ state: "reversed"; transactionId: string | null; replayed: boolean }> {
  const { tx, organizationId } = env;
  await lockPayment(tx, input.paymentEventId);
  const event = await eventById(tx, input.paymentEventId);
  if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
  const last = await latestTransition(tx, event.id);
  if (last?.toState === "reversed") return { state: "reversed", transactionId: last.transactionId, replayed: true };

  let reversalId: string | null = null;
  if (last?.toState === "allocated" || last?.toState === "reconciled") {
    if (!(await loadEntitlements(tx)).includes("billing")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Billing is not licensed, so the posting cannot be reversed" });
    const reversed = await reversePayment(tx, organizationId, { paymentEventId: event.id, reason: input.reason, actorUserId: env.actor.userId });
    reversalId = reversed.transactionId;
  }
  if (last?.toState === "unmatched") await resolveByDedupeKey(tx, unmatchedKey(event.id), "Reversed");
  await moveTo(env, event, "reversed", { reason: input.reason, detail: { reversalTransactionId: reversalId } });
  return { state: "reversed", transactionId: reversalId, replayed: false };
}
