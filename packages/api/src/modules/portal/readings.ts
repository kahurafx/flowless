import { readingSubmission } from "@flowless/db/schema/portal";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { ownUploadedPhotos } from "../../kernel/customer-files";
import { defineConsumer } from "../../kernel/events";
import { notify } from "../../kernel/notification-store";
import { customerMeters, customerReadings, readingById, readingDisagreementResolved, readingPhotoRequired, submitCustomerReading } from "../metering";
import { customerEnv, getBill, inScope, need, notFound, scopesOf, type AccountScope, type CustomerCtx } from "./customer";
import { readingDisputeSetting } from "./settings";
import { daysBetween } from "@flowless/shared-types";
import { organizationToday } from "../../kernel/regional";

/*
 * Customer readings in the portal (Phase 9 P4: M-03, M-11). The customer sends the value they see on their dial, with a photo
 * if they like; Metering records it as source `customer` and compares it with the meter reader's (never billing by itself). A
 * customer sees only plain words: received, under review, and the outcome. The bill-level "my reading is different" is the same
 * reading tied to an issued bill, with a photo, inside a window, raising a case at high priority.
 */

// A reading may be sent late (the phone was offline, M-11), but not months after the dial was read.
const MAX_AGE_MS = 62 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const READING_TEMPLATES = { received: "portal.reading_received", confirmed: "portal.reading_confirmed", corrected: "portal.reading_corrected" } as const;

const reading = z.object({
  /** Minted by the device: repeating the call returns the same reading and sends nothing twice. */
  id: z.uuid(),
  value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** A photo of the dial from `uploads.announce` / `confirm`. */
  photoFileId: z.uuid().optional(),
  /** When the dial was read; defaults to now. */
  readAt: z.date().optional(),
  note: z.string().trim().max(300).default(""),
  /** Needed only when the account has more than one meter. */
  meterId: z.uuid().optional(),
});

export const submitInput = reading.extend({ accountId: z.uuid() });
export const disputeInput = reading.extend({ billId: z.uuid() });

const toScope = (s: AccountScope) => ({ accountId: s.accountId, current: s.current, periods: s.periods });

async function resolveMeter(ctx: CustomerCtx, scope: AccountScope, meterId: string | undefined) {
  const meters = await customerMeters(ctx.tx, [toScope(scope)]);
  const meter = meterId ? meters.find((m) => m.meterId === meterId) : meters.length === 1 ? meters[0] : undefined;
  if (!meter) {
    if (!meterId && meters.length > 1) throw new TRPCError({ code: "BAD_REQUEST", message: "This account has more than one meter. Say which one you are reading." });
    throw notFound("That meter");
  }
  return meter;
}

function readAtOf(input: { readAt?: Date | undefined }): Date {
  const readAt = input.readAt ?? new Date();
  if (readAt.getTime() > Date.now() + 10 * 60 * 1000) throw new TRPCError({ code: "BAD_REQUEST", message: "A reading cannot be dated in the future" });
  if (readAt.getTime() < Date.now() - MAX_AGE_MS) throw new TRPCError({ code: "BAD_REQUEST", message: "That reading is too old to send. Please read the dial again." });
  return readAt;
}

async function submit(ctx: CustomerCtx, scope: AccountScope, input: z.infer<typeof reading>, extra: { cycleDate?: string; dispute?: { priority: "high" | "normal"; billId: string } }) {
  const identityId = ctx.customer.identityId;
  const seen = (await ctx.tx.select().from(readingSubmission).where(eq(readingSubmission.readingId, input.id)))[0];
  if (seen && seen.identityId !== identityId) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
  if (!seen) {
    const limit = (await ctx.config(readingDisputeSetting)).perDayLimit;
    const [sent] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(readingSubmission).where(and(eq(readingSubmission.identityId, identityId), gt(readingSubmission.createdAt, new Date(Date.now() - DAY_MS))));
    if ((sent?.n ?? 0) >= limit) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "You have sent several readings today. Please try again tomorrow." });
  }
  if (input.photoFileId && !(await ownUploadedPhotos(ctx.tx, identityId, [input.photoFileId])).has(input.photoFileId)) throw new TRPCError({ code: "BAD_REQUEST", message: "That photo was not found. Send the photo again." });
  const meter = await resolveMeter(ctx, scope, input.meterId);
  const result = await submitCustomerReading(customerEnv(ctx), [toScope(scope)], {
    id: input.id,
    accountId: scope.accountId,
    meterId: meter.meterId,
    value: input.value,
    // A retry without a time keeps the time of the first try, so it is the same request (M-04).
    readAt: seen ? ((await readingById(ctx.tx, input.id))?.readAt ?? readAtOf(input)) : readAtOf(input),
    photoFileId: input.photoFileId,
    note: input.note,
    ...(extra.cycleDate ? { cycleDate: extra.cycleDate } : {}),
    ...(extra.dispute ? { dispute: extra.dispute } : {}),
  });
  await ctx.tx.insert(readingSubmission).values({ organizationId: ctx.organizationId, readingId: result.reading.id, identityId, accountId: scope.accountId }).onConflictDoNothing();
  if (!result.replayed) {
    await ctx.audit({ action: "portal.reading_submitted", subjectType: "reading", subjectId: result.reading.id, after: { accountId: scope.accountId, dispute: Boolean(extra.dispute), reference: result.reference } });
    // The acknowledgement with the reference, once: keyed on the case, so a replay of the submit sends nothing.
    if (result.reference && result.caseId) {
      await ctx.notify({
        to: { phone: ctx.customer.phone },
        channels: ["sms"],
        topic: READING_TEMPLATES.received,
        title: "We received your reading",
        template: READING_TEMPLATES.received,
        data: { reference: result.reference, accountNumber: scope.number, value: input.value },
        dedupeKey: `${READING_TEMPLATES.received}:${result.caseId}`,
      });
    }
  }
  return { readingId: result.reading.id, replayed: result.replayed, status: result.outcome.status, message: result.outcome.message, reference: result.reference };
}

/** "Here is my reading": a meter the customer holds now. */
export async function submitReading(ctx: CustomerCtx, input: z.infer<typeof submitInput>) {
  await need(ctx, "metering", "Readings");
  const scope = inScope(await scopesOf(ctx), input.accountId);
  if (!scope.current) throw notFound("That account");
  return submit(ctx, scope, input, {});
}

/** "My reading is different" on an issued bill (window, photo and priority from `portal.readingDispute`). */
export async function disputeBillReading(ctx: CustomerCtx, input: z.infer<typeof disputeInput>) {
  await need(ctx, "metering", "Readings");
  const bill = await getBill(ctx, input.billId);
  if (bill.kind !== "invoice" || bill.status === "voided") throw notFound("That bill");
  const scope = inScope(await scopesOf(ctx), bill.accountId);
  if (!scope.current) throw notFound("That bill");
  const settings = await ctx.config(readingDisputeSetting);
  if (settings.photoRequired && !input.photoFileId) throw new TRPCError({ code: "BAD_REQUEST", message: "Please attach a photo of your meter's dial so we can check your reading quickly." });
  // Bills carry organization dates, so their age counts in them (NF-33).
  const age = daysBetween(bill.issuedOn, await organizationToday(ctx.tx));
  const inWindow = age <= settings.windowDays;
  const priority = inWindow && input.photoFileId ? ("high" as const) : ("normal" as const);
  // The disputed bill's own cycle, so a reading sent after the month ends still meets the meter reader's reading for it.
  const cycleDate = bill.periodFrom ?? `${bill.issuedOn.slice(0, 7)}-01`;
  const done = await submit(ctx, scope, input, { cycleDate, dispute: { priority, billId: bill.id } });
  return { ...done, priority, outsideWindow: !inWindow };
}

export async function listMyReadings(ctx: CustomerCtx, input: { accountId?: string | undefined; limit: number }) {
  await need(ctx, "metering", "Readings");
  const scopes = await scopesOf(ctx);
  if (input.accountId) inScope(scopes, input.accountId);
  return customerReadings(ctx.tx, scopes.map(toScope), { ...(input.accountId ? { accountId: input.accountId } : {}), limit: input.limit });
}

/** The meters the customer holds now with the last reading that stands for billing, read-only. */
export async function myMeters(ctx: CustomerCtx) {
  await need(ctx, "metering", "Readings");
  const scopes = await scopesOf(ctx);
  const meters = await customerMeters(ctx.tx, scopes.map(toScope));
  // M-04: the organization's `metering.photos` rule, so the form can ask for the photo. The server accepts a reading without one.
  const photoRequired = await readingPhotoRequired(ctx.tx);
  return meters.map((m) => ({ photoRequired, accountNumber: scopes.find((s) => s.accountId === m.accountId)!.number, accountId: m.accountId, meterId: m.meterId, dialDigits: m.dialDigits, lastReading: m.lastReading }));
}

/**
 * The outcome message (once per case): when staff end a disagreement the customer who sent the reading is told in plain words.
 * Replays send nothing; a reading nobody sent through the portal has nobody to tell.
 */
export const notifyReadingOutcome = defineConsumer({
  name: "portal.notify_reading_outcome",
  module: "portal",
  event: readingDisagreementResolved,
  async handle(ctx, e) {
    if (ctx.replay) return;
    const [sub] = await ctx.tx.select().from(readingSubmission).where(eq(readingSubmission.readingId, e.customerReadingId));
    if (!sub) return;
    const [identity] = await ctx.tx.execute<{ phone: string }>(sql`select phone from portal.customer_identity where id = ${sub.identityId}`);
    if (!identity) return;
    const customer = await readingById(ctx.tx, e.customerReadingId);
    const accepted = e.outcome === "accepted_customer";
    await notify(ctx.tx, ctx.organizationId, {
      to: { phone: identity.phone },
      channels: ["sms"],
      topic: accepted ? READING_TEMPLATES.corrected : READING_TEMPLATES.confirmed,
      title: "Your reading was checked",
      template: accepted ? READING_TEMPLATES.corrected : READING_TEMPLATES.confirmed,
      data: { reference: e.reference, reason: e.reason, value: customer?.value ?? "" },
      dedupeKey: `portal.reading_outcome:${e.disagreementId}`,
    });
  },
});
