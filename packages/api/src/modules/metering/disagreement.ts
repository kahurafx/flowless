import type { Transaction } from "@flowless/db";
import { disagreementStep, readingDisagreement } from "@flowless/db/schema/metering";
import { DISAGREEMENT_FINAL_STEPS, type CustomerReadingStatus, type DisagreementOrigin, type DisagreementPriority, type DisagreementReason } from "@flowless/shared-types";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { randomInt } from "node:crypto";
import type { ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { servicePointOf } from "../accounts";
import { compareReadings, type Comparison } from "./disagreement-math";
import { meteringDisagreementSetting, readingBillingPort, readingDisagreementOpened, readingDisagreementResolved, type ReadingBillingFacts } from "./disagreement-events";
import { queryReadings, type ReadingView } from "./reads";
import { meteringValidationSetting } from "./settings";

/*
 * Reading disagreements (Phase 9 P4): gathering what the pure comparison needs from Metering's own readings, opening a case, and
 * the derived views of one. Nothing here updates a row: a case is an insert-only record plus its steps, and whether it is open,
 * who is right and what the readings imply are computed when asked.
 */

export const FINAL_STEPS: readonly string[] = DISAGREEMENT_FINAL_STEPS;

/** Compares a customer's reading (not yet or already stored) with a cleared staff reading of the same meter. */
export async function compareWithStaff(tx: Transaction, staff: ReadingView, customer: { id?: string; value: number; readAt: Date }): Promise<Comparison> {
  const config = (await readSetting(tx, meteringDisagreementSetting)).value;
  const validation = (await readSetting(tx, meteringValidationSetting)).value;
  const earlier = staff.readAt < customer.readAt ? staff.readAt : customer.readAt;
  const skip = [staff.id, ...(customer.id ? [customer.id] : [])];
  const rows = await queryReadings(tx, {
    where: [
      sql`r.meter_id = ${staff.meterId}`,
      sql`r.source <> 'estimate' and s.status = 'valid' and s.cleared`,
      sql`r.read_at < ${earlier.toISOString()}::timestamptz`,
      sql`r.id not in (${sql.join(skip.map((i) => sql`${i}`), sql`, `)})`,
    ],
    limit: config.historyIntervals + 2,
  });
  const baseline = rows[0] ? { value: rows[0].value, readAt: rows[0].readAt } : null;
  return compareReadings({
    staff: { value: staff.value, readAt: staff.readAt },
    customer: { value: customer.value, readAt: customer.readAt },
    baseline,
    history: rows.slice(1).map((r) => ({ value: r.value, readAt: r.readAt })),
    config: { toleranceUnits: config.toleranceUnits, tolerancePercent: config.tolerancePercent, historyIntervals: config.historyIntervals, highFactor: validation.highFactor },
  });
}

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newReference = () => `RD-${Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;

export interface OpenInput {
  customer: ReadingView;
  staff: ReadingView;
  comparison: Comparison;
  origin: DisagreementOrigin;
  priority: DisagreementPriority;
  billId?: string | null;
  /** The system closes the case at once (a bill dispute whose readings agree): no review exception. */
  closeAtOnce?: boolean;
}

/** The reason a case is for: how the readings disagree, or that the customer disputed the bill although they agree. */
const reasonOf = (c: Comparison): DisagreementReason => (c.agree ? "customer_dispute" : c.reason === "lower" ? "lower" : "excess");

/** Opens the case, raises the single review exception (type READING_DISAGREEMENT, owner the supervisors' queue) and publishes the event. */
export async function openDisagreement(env: ActionEnv, input: OpenInput) {
  const { customer, staff, comparison } = input;
  const sp = await servicePointOf(env.tx, customer.servicePointId);
  let reference = newReference();
  for (let i = 0; i < 5; i++) {
    const [taken] = await env.tx.select({ id: readingDisagreement.id }).from(readingDisagreement).where(eq(readingDisagreement.reference, reference));
    if (!taken) break;
    reference = newReference();
  }
  const [row] = await env.tx
    .insert(readingDisagreement)
    .values({
      organizationId: env.organizationId,
      reference,
      customerReadingId: customer.id,
      staffReadingId: staff.id,
      meterId: customer.meterId,
      accountId: customer.accountId,
      reason: reasonOf(comparison),
      origin: input.origin,
      priority: input.priority,
      billId: input.billId ?? null,
      evidence: JSON.parse(JSON.stringify(comparison)) as object,
    })
    .returning();
  const c = row!;
  if (!input.closeAtOnce) {
    await raiseException(env.tx, env.organizationId, {
      type: "READING_DISAGREEMENT",
      source: "metering",
      title: `${input.priority === "high" ? "[High] " : ""}Customer reading ${customer.value} disagrees with ${staff.value} (${reference})`,
      detail: `${comparison.reason === "lower" ? "The later reading is below the earlier one" : "The readings differ by more than the days between them explain"}: difference ${comparison.difference}, ${comparison.elapsedDays.toFixed(1)} days apart.`,
      subject: { kind: "reading", ref: customer.id },
      areaId: sp?.areaId ?? null,
      routeId: sp?.routeId ?? null,
      ownerUserId: null,
      dedupeKey: `reading:${customer.id}`,
    });
  }
  await env.audit({ action: "metering.disagreement_open", subjectType: "reading_disagreement", subjectId: c.id, after: { reference, reason: c.reason, origin: c.origin, priority: c.priority, customerReadingId: customer.id, staffReadingId: staff.id } });
  await env.publish(readingDisagreementOpened, { disagreementId: c.id, reference, accountId: c.accountId, meterId: c.meterId, customerReadingId: customer.id, staffReadingId: staff.id, priority: c.priority, reason: c.reason, origin: c.origin, billId: c.billId });
  return c;
}

export type DisagreementRow = typeof readingDisagreement.$inferSelect;
export type StepRow = typeof disagreementStep.$inferSelect;

export interface DisagreementState {
  state: "open" | "confirmed_staff" | "accepted_customer";
  /** A re-read was asked for and the case is still open. */
  rereadRequested: boolean;
  steps: StepRow[];
}

export async function stepsOf(tx: Transaction, ids: readonly string[]): Promise<Map<string, StepRow[]>> {
  const out = new Map<string, StepRow[]>();
  if (ids.length === 0) return out;
  const rows = await tx.select().from(disagreementStep).where(inArray(disagreementStep.disagreementId, [...ids])).orderBy(asc(disagreementStep.seq));
  for (const r of rows) out.set(r.disagreementId, [...(out.get(r.disagreementId) ?? []), r]);
  return out;
}

export function stateOf(steps: readonly StepRow[]): DisagreementState {
  const final = steps.find((s) => FINAL_STEPS.includes(s.kind));
  return { state: final ? (final.kind as "confirmed_staff" | "accepted_customer") : "open", rereadRequested: steps.some((s) => s.kind === "reread_requested"), steps: [...steps] };
}

export async function disagreementRow(tx: Transaction, id: string): Promise<DisagreementRow | null> {
  const [row] = await tx.select().from(readingDisagreement).where(eq(readingDisagreement.id, id));
  return row ?? null;
}

export async function disagreementOfReading(tx: Transaction, customerReadingId: string): Promise<DisagreementRow | null> {
  const [row] = await tx.select().from(readingDisagreement).where(eq(readingDisagreement.customerReadingId, customerReadingId));
  return row ?? null;
}

/** The case a reading is part of, whether it is the customer's reading or the reader's. */
export async function disagreementOfAnyReading(tx: Transaction, readingId: string): Promise<DisagreementRow | null> {
  const [row] = await tx.select().from(readingDisagreement).where(or(eq(readingDisagreement.customerReadingId, readingId), eq(readingDisagreement.staffReadingId, readingId)));
  return row ?? null;
}

/**
 * Published read (D-02, Phase 10): which of these accounts have a reading disagreement still open, with its reference and age.
 * Collections must not disconnect such an account. Derived from the case and its steps.
 */
export async function accountsWithOpenDisagreement(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, { disagreementId: string; reference: string; openedAt: Date; priority: DisagreementPriority }[]>> {
  const out = new Map<string, { disagreementId: string; reference: string; openedAt: Date; priority: DisagreementPriority }[]>();
  if (accountIds.length === 0) return out;
  const rows = await tx
    .select()
    .from(readingDisagreement)
    .where(
      and(
        inArray(readingDisagreement.accountId, [...accountIds]),
        sql`not exists (select 1 from metering.disagreement_step s where s.organization_id = ${readingDisagreement.organizationId} and s.disagreement_id = ${readingDisagreement.id} and s.kind in ('confirmed_staff', 'accepted_customer'))`,
      ),
    )
    .orderBy(desc(readingDisagreement.openedAt));
  for (const r of rows) out.set(r.accountId!, [...(out.get(r.accountId!) ?? []), { disagreementId: r.id, reference: r.reference, openedAt: r.openedAt, priority: r.priority }]);
  return out;
}

/** A customer's reading in an open case is decided through the case (so the customer is told and Billing is asked to correct), not by approve or void. */
export async function assertNotInOpenCase(tx: Transaction, readingId: string): Promise<void> {
  const c = await disagreementOfReading(tx, readingId);
  if (c && stateOf((await stepsOf(tx, [c.id])).get(c.id) ?? []).state === "open") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `That reading is part of disagreement ${c.reference}; resolve it there` });
  }
}

export async function billingFactsFor(tx: Transaction, accountId: string | null, readAt: Date): Promise<ReadingBillingFacts> {
  const facts = accountId ? await readingBillingPort.resolve(tx) : null;
  return facts && accountId ? facts(tx, { accountId, readAt }) : { billed: false, invoiceNumber: null };
}

/** Records the final step of a case: it ends, the exception closes and the outcome is published (the portal messages the customer). */
export async function finishDisagreement(env: ActionEnv, c: DisagreementRow, outcome: "confirmed_staff" | "accepted_customer", reason: string, resultReadingId: string | null, readAt: Date) {
  await env.tx.insert(disagreementStep).values({ organizationId: env.organizationId, disagreementId: c.id, kind: outcome, reason, actorUserId: env.actor.userId, resultReadingId });
  await resolveByDedupeKey(env.tx, `reading:${c.customerReadingId}`, reason);
  await resolveByDedupeKey(env.tx, `reread:${c.id}`, reason);
  const billed = (await billingFactsFor(env.tx, c.accountId, readAt)).billed;
  await env.audit({ action: "metering.disagreement_resolve", subjectType: "reading_disagreement", subjectId: c.id, after: { outcome, resultReadingId, billed }, reason });
  await env.publish(readingDisagreementResolved, { disagreementId: c.id, reference: c.reference, accountId: c.accountId, meterId: c.meterId, customerReadingId: c.customerReadingId, staffReadingId: c.staffReadingId, priority: c.priority, outcome, reason, resultReadingId, billed });
  return billed;
}

/** A bill dispute whose readings agree: the system closes the case at once with a plain reason. */
export async function closeAgreeingDispute(env: ActionEnv, c: DisagreementRow, reason: string) {
  const customer = await queryReadings(env.tx, { where: [sql`r.id = ${c.customerReadingId}`], limit: 1 });
  await finishDisagreement(env, c, "confirmed_staff", reason, null, customer[0]?.readAt ?? new Date());
}

const OUTCOME_TEXT = {
  received: "We have your reading. It agrees with ours, so nothing more is needed.",
  under_review: "We are checking your reading against the meter reader's. We will message you with the result.",
  accepted: "Your reading is being used for your bill.",
  reviewed: "We checked your reading and kept the meter reader's, because it was reviewed. The reason is in your message.",
} as const;

export interface CustomerReadingOutcome {
  status: CustomerReadingStatus;
  message: string;
  reference: string | null;
  /** The plain reason staff gave when the case ended. */
  reason: string | null;
}

/**
 * What a customer may be told about readings they sent: received, under review, or the outcome. Never "discarded" or "voided".
 * Derived from the reading's flags and status and its case, if any.
 */
export async function customerOutcomes(tx: Transaction, readings: readonly ReadingView[]): Promise<Map<string, CustomerReadingOutcome>> {
  const cases = readings.length
    ? await tx.select().from(readingDisagreement).where(inArray(readingDisagreement.customerReadingId, readings.map((r) => r.id)))
    : [];
  const steps = await stepsOf(tx, cases.map((c) => c.id));
  const out = new Map<string, CustomerReadingOutcome>();
  for (const r of readings) {
    const c = cases.find((x) => x.customerReadingId === r.id);
    if (c) {
      const s = stateOf(steps.get(c.id) ?? []);
      const final = s.steps.find((x) => FINAL_STEPS.includes(x.kind));
      if (s.state === "open") out.set(r.id, { status: "under_review", message: OUTCOME_TEXT.under_review, reference: c.reference, reason: null });
      else out.set(r.id, { status: s.state === "accepted_customer" ? "accepted" : "reviewed", message: s.state === "accepted_customer" ? "We checked and used your reading. Thank you." : OUTCOME_TEXT.reviewed, reference: c.reference, reason: final?.reason ?? null });
    } else if (r.flags.includes("AGREES_WITH_STAFF")) out.set(r.id, { status: "received", message: OUTCOME_TEXT.received, reference: null, reason: null });
    else if (r.status === "valid" && r.cleared) out.set(r.id, { status: "accepted", message: OUTCOME_TEXT.accepted, reference: null, reason: null });
    else out.set(r.id, { status: "under_review", message: OUTCOME_TEXT.under_review, reference: null, reason: null });
  }
  return out;
}
