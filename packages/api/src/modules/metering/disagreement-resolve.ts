import type { Transaction } from "@flowless/db";
import { disagreementStep, readingDisagreement } from "@flowless/db/schema/metering";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { raiseException } from "../../kernel/exception-store";
import { fileLinks } from "../../kernel/customer-files";
import type { Storage } from "../../kernel/storage";
import { accountVisibleTo, servicePointOf, visibleAccountIds, type Viewer } from "../accounts";
import { billingFactsFor, compareWithStaff, disagreementRow, finishDisagreement, stateOf, stepsOf, type DisagreementRow } from "./disagreement";
import { derivedId } from "./outcomes";
import { resolveMissingPhoto } from "./photo-rule";
import { readingById, type ReadingView } from "./reads";
import { approveReading, correctReading } from "./readings";
import { lockMeter } from "./steps";
import { todayIn, daysBetween } from "@flowless/shared-types";
import { organizationTimeZone } from "../../kernel/regional";

/*
 * Resolving a reading disagreement (Phase 9 P4). Three things staff can do, all through status rows and new readings, never an
 * edit: confirm the technician's reading (the customer's stays on record, reviewed, never billed), accept the customer's
 * (a corrected reading replaces the technician's through the existing correction path, so Billing's own correction-needed rule
 * fires when the period was billed; see billing/correction-needed.ts), or ask for a re-read (an exception for the reader).
 */

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Disagreement not found" });
const reasonSchema = z.string().trim().min(3, "Say why").max(500);
export const resolveInputSchema = z.object({ id: z.uuid(), reason: reasonSchema });
export const rereadInputSchema = z.object({ id: z.uuid(), reason: reasonSchema, assignToUserId: z.uuid().optional() });

async function loadOpen(env: UserActionEnv, id: string) {
  const first = await disagreementRow(env.tx, id);
  if (!first) throw notFound();
  await lockMeter(env.tx, first.meterId);
  // Re-read after the lock: a second resolver waits here and then sees the first one's step.
  const c = (await disagreementRow(env.tx, id))!;
  const state = stateOf((await stepsOf(env.tx, [id])).get(id) ?? []);
  return { c, state };
}

/** Whoever resolves an already resolved case the same way gets the first answer back; a different way is refused. */
function settled(c: DisagreementRow, state: ReturnType<typeof stateOf>, want: "confirmed_staff" | "accepted_customer") {
  if (state.state === "open") return null;
  if (state.state !== want) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This case was already resolved the other way" });
  const final = state.steps.find((s) => s.kind === want);
  return { disagreementId: c.id, reference: c.reference, outcome: want, billed: null as boolean | null, resultReadingId: final?.resultReadingId ?? null, replayed: true as const };
}

export async function confirmStaffReading(env: UserActionEnv, input: z.infer<typeof resolveInputSchema>) {
  const { c, state } = await loadOpen(env, input.id);
  const again = settled(c, state, "confirmed_staff");
  if (again) return again;
  const staff = (await readingById(env.tx, c.staffReadingId))!;
  const customer = (await readingById(env.tx, c.customerReadingId))!;
  if (staff.status !== "valid") throw new TRPCError({ code: "PRECONDITION_FAILED", message: `The technician's reading is ${staff.status}; ask for a re-read instead` });
  // Deciding the case is the review of the customer's reading (it cannot be approved or voided while the case is open).
  await resolveMissingPhoto(env.tx, customer.id, input.reason);
  const billed = await finishDisagreement(env, c, "confirmed_staff", input.reason, null, customer.readAt);
  return { disagreementId: c.id, reference: c.reference, outcome: "confirmed_staff" as const, billed: billed as boolean | null, resultReadingId: null as string | null, replayed: false as const };
}

export async function acceptCustomerReading(env: UserActionEnv, input: z.infer<typeof resolveInputSchema>) {
  const { c, state } = await loadOpen(env, input.id);
  const again = settled(c, state, "accepted_customer");
  if (again) return again;
  const staff = (await readingById(env.tx, c.staffReadingId))!;
  const customer = (await readingById(env.tx, c.customerReadingId))!;
  if (staff.status !== "valid") throw new TRPCError({ code: "PRECONDITION_FAILED", message: `The technician's reading is ${staff.status}; ask for a re-read instead` });
  // The customer's value stands in the technician's place, dated as the technician's reading was (so it belongs to the same
  // billing period): a correction through the ordinary path. The technician's reading is superseded, not edited or deleted.
  const corrected = await correctReading(env, {
    id: derivedId(`disagreement:${c.id}:accepted`),
    readingId: staff.id,
    value: customer.value,
    source: "office",
    quality: "good",
    note: `Customer's reading accepted (${c.reference}): dial read ${todayIn(await organizationTimeZone(env.tx), customer.readAt)}`,
    ...(customer.photoFileId ? { photoFileId: customer.photoFileId } : {}),
    rolloverConfirmed: false,
    reason: `Accepted the customer's reading (${c.reference}): ${input.reason}`,
  }, { photoExempt: true });
  let result = corrected.reading;
  if (!result.cleared) result = (await approveReading(env, { readingId: result.id, rollover: false, reason: `Accepted the customer's reading (${c.reference})` })).reading;
  await resolveMissingPhoto(env.tx, customer.id, input.reason);
  const billed = await finishDisagreement(env, c, "accepted_customer", input.reason, result.id, staff.readAt);
  return { disagreementId: c.id, reference: c.reference, outcome: "accepted_customer" as const, billed: billed as boolean | null, resultReadingId: result.id as string | null, replayed: false as const };
}

export async function requestReread(env: UserActionEnv, input: z.infer<typeof rereadInputSchema>) {
  const { c, state } = await loadOpen(env, input.id);
  if (state.state !== "open") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This case is already resolved" });
  if (state.rereadRequested) return { disagreementId: c.id, reference: c.reference, replayed: true as const };
  const staff = (await readingById(env.tx, c.staffReadingId))!;
  const sp = await servicePointOf(env.tx, staff.servicePointId);
  await env.tx.insert(disagreementStep).values({ organizationId: env.organizationId, disagreementId: c.id, kind: "reread_requested", reason: input.reason, actorUserId: env.actor.userId });
  // Work Orders publishes no way to raise a job (docs/build-plan.md), so the re-read is an exception for the reader (or the person named).
  await raiseException(env.tx, env.organizationId, {
    type: "READING_EXCEPTION",
    source: "metering",
    title: `Re-read the meter for ${c.reference}`,
    detail: input.reason,
    subject: { kind: "reading", ref: staff.id },
    areaId: sp?.areaId ?? null,
    routeId: sp?.routeId ?? null,
    ownerUserId: input.assignToUserId ?? staff.readerUserId,
    dedupeKey: `reread:${c.id}`,
  });
  await env.audit({ action: "metering.disagreement_reread", subjectType: "reading_disagreement", subjectId: c.id, reason: input.reason });
  return { disagreementId: c.id, reference: c.reference, replayed: false as const };
}

/* ---------- views ---------- */

const photoOf = (r: ReadingView) => ({ fileId: r.photoFileId, latitude: r.latitude, longitude: r.longitude });
const present = (r: ReadingView) => ({ id: r.id, value: r.value, readAt: r.readAt, recordedAt: r.recordedAt, source: r.source, readerUserId: r.readerUserId, status: r.status, cleared: r.cleared, flags: r.flags, previousValue: r.previousValue, units: r.units, ...photoOf(r) });

export async function disagreementView(tx: Transaction, viewer: Viewer, id: string, storage?: Storage) {
  const c = await disagreementRow(tx, id);
  if (!c) throw notFound();
  if (viewer.scope.kind !== "all" && (!c.accountId || !(await accountVisibleTo(tx, viewer, c.accountId)))) throw notFound();
  const customer = (await readingById(tx, c.customerReadingId))!;
  const staff = (await readingById(tx, c.staffReadingId))!;
  const steps = (await stepsOf(tx, [c.id])).get(c.id) ?? [];
  return {
    id: c.id,
    reference: c.reference,
    accountId: c.accountId,
    meterId: c.meterId,
    reason: c.reason,
    origin: c.origin,
    priority: c.priority,
    billId: c.billId,
    openedAt: c.openedAt,
    ageDays: ageDaysOf(c.openedAt, await organizationTimeZone(tx)),
    ...stateOf(steps),
    customerReading: present(customer),
    staffReading: present(staff),
    // The comparison as it is now, from the readings (the stored copy is only the record of what opened the case).
    comparison: await compareWithStaff(tx, staff, { id: customer.id, value: customer.value, readAt: customer.readAt }),
    billing: await billingFactsFor(tx, c.accountId, staff.readAt),
    // Short-lived links to the dial photos (the customer's, and the reader's when there is one).
    photos: Object.fromEntries([...(await fileLinks(tx, [customer.photoFileId, staff.photoFileId].filter((x): x is string => !!x), storage))]),
  };
}

/** The organization's calendar days since the case was opened (NF-33): 0 is today. */
const ageDaysOf = (openedAt: Date, timeZone: string) => Math.max(0, daysBetween(todayIn(timeZone, openedAt), todayIn(timeZone)));

export const listInputSchema = z.object({ state: z.enum(["open", "resolved", "all"]).default("open"), accountId: z.uuid().optional(), limit: z.number().int().min(1).max(200).default(50) });

export async function listDisagreements(tx: Transaction, viewer: Viewer, input: z.infer<typeof listInputSchema>) {
  const visible = viewer.scope.kind === "all" ? null : await visibleAccountIds(tx, viewer);
  const rows = await tx
    .select()
    .from(readingDisagreement)
    .where(
      and(
        input.accountId ? eq(readingDisagreement.accountId, input.accountId) : undefined,
        visible ? sql`${readingDisagreement.accountId} in (${sql.join(visible.length ? visible.map((v) => sql`${v}`) : [sql`null`], sql`, `)})` : undefined,
        input.state === "all"
          ? undefined
          : sql`${input.state === "open" ? sql`not exists` : sql`exists`} (select 1 from metering.disagreement_step s where s.organization_id = ${readingDisagreement.organizationId} and s.disagreement_id = ${readingDisagreement.id} and s.kind in ('confirmed_staff', 'accepted_customer'))`,
      ),
    )
    .orderBy(sql`(${readingDisagreement.priority} = 'high') desc`, desc(readingDisagreement.openedAt))
    .limit(input.limit);
  const steps = await stepsOf(tx, rows.map((r) => r.id));
  const timeZone = await organizationTimeZone(tx);
  return rows.map((r) => ({ id: r.id, reference: r.reference, accountId: r.accountId, meterId: r.meterId, reason: r.reason, origin: r.origin, priority: r.priority, openedAt: r.openedAt, ageDays: ageDaysOf(r.openedAt, timeZone), ...stateOf(steps.get(r.id) ?? []) }));
}
