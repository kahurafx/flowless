import { todayIn } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import type { ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import { recheckActivation, recordApplicationPaid } from "../accounts";
import { postPayment } from "../billing";
import { clearReceiptFailure, issueReceipt } from "./receipts";
import { eventById, latestTransition, lockPayment, moveTo } from "./store";

/*
 * Posting a matched payment (P-04): Billing's published `postPayment`, idempotent by the
 * payment event id, then Accounts' `recheckActivation` and, when the event names an
 * application, `recordApplicationPaid`. All through the modules' index files. A failure in
 * any of them rolls back only its own savepoint, leaves the payment `matched` and becomes an
 * exception with an owner and an age (NF-24); `postMatched` can be run again.
 */

export type PostOutcome =
  | { posted: true; eventId: string; transactionId: string; replayed: boolean }
  | { posted: false; eventId: string; reason: string };

export const postFailureKey = (eventId: string) => `payments.post:${eventId}`;

async function fail(env: ActionEnv, eventId: string, providerReference: string, reason: string): Promise<PostOutcome> {
  await raiseException(env.tx, env.organizationId, {
    type: "JOB_FAILURE",
    source: "payments",
    title: `Payment ${providerReference} could not be posted`,
    detail: reason,
    subject: { kind: "payment", ref: providerReference },
    dedupeKey: postFailureKey(eventId),
  });
  return { posted: false, eventId, reason };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Unknown error");

export async function postMatched(env: ActionEnv, eventId: string): Promise<PostOutcome> {
  const { tx, organizationId } = env;
  await lockPayment(tx, eventId);
  const event = await eventById(tx, eventId);
  if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
  const last = await latestTransition(tx, eventId);
  if (last?.toState === "allocated" && last.transactionId) {
    if (last.accountId && (await issueReceipt(env, event, last.accountId))) await clearReceiptFailure(tx, eventId);
    return { posted: true, eventId, transactionId: last.transactionId, replayed: true };
  }
  if (last?.toState !== "matched" || !last.accountId) {
    throw new TRPCError({ code: "CONFLICT", message: `Only a matched payment can be posted; this one is ${last?.toState ?? "new"}` });
  }
  if (!(await loadEntitlements(tx)).includes("billing")) return { posted: false, eventId, reason: "Billing is not licensed, so the payment stays matched" };

  const accountId = last.accountId;
  const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
  let posted: Awaited<ReturnType<typeof postPayment>>;
  try {
    posted = await tx.transaction((sp) =>
      postPayment(sp, organizationId, {
        accountId,
        amount: event.amount,
        currency: event.currency,
        paymentEventId: event.id,
        receivedOn: todayIn(timeZone, event.occurredAt),
        reference: event.providerReference,
        channel: event.channel,
        actorUserId: env.actor.userId,
      }),
    );
  } catch (error) {
    return fail(env, eventId, event.providerReference, messageOf(error));
  }

  // What the payment may unlock. Neither undoes the posting: a problem is an exception and the detail says so.
  const detail: Record<string, unknown> = {
    allocations: posted.allocations.map((a) => ({ kind: a.kind, documentId: a.documentId, amount: a.amount.toString() })),
    replayed: posted.replayed,
  };
  try {
    detail.activation = await tx.transaction((sp) => recheckActivation(sp, organizationId, accountId));
  } catch (error) {
    detail.activation = { activated: false, problem: messageOf(error) };
  }
  if (event.applicationId) {
    const applicationId = event.applicationId;
    try {
      await tx.transaction((sp) => recordApplicationPaid({ ...env, tx: sp }, { applicationId, paymentRef: event.providerReference, id: event.id }));
      detail.applicationPaid = { applicationId, ok: true };
    } catch (error) {
      detail.applicationPaid = { applicationId, ok: false, problem: messageOf(error) };
      await raiseException(tx, organizationId, {
        type: "JOB_FAILURE",
        source: "payments",
        title: `Payment ${event.providerReference} could not mark its application paid`,
        detail: messageOf(error),
        subject: { kind: "payment", ref: event.providerReference },
        dedupeKey: `payments.application_paid:${eventId}`,
      });
    }
  }
  await moveTo(env, event, "allocated", { transactionId: posted.transactionId, reason: "Posted to the ledger", detail });
  await resolveByDedupeKey(tx, postFailureKey(eventId), "The payment was posted");
  // P-10: the receipt and its notification; a failure is an exception and never undoes the posting.
  if (await issueReceipt(env, event, accountId)) await clearReceiptFailure(tx, eventId);
  return { posted: true, eventId, transactionId: posted.transactionId, replayed: posted.replayed };
}
