import { memberPermission, type Transaction } from "@flowless/db";
import { meter, readAttempt, reading, readingStatus } from "@flowless/db/schema/metering";
import { effectivePermissions, parseRoles } from "@flowless/shared-types";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { systemEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { CUSTOMER_UPLOAD_KIND, fileLinks, fileRecord } from "../../kernel/customer-files";
import { openExceptionsByKey, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { cancelQueuedJob, defineJob, enqueueJob } from "../../kernel/jobs";
import { loadScope } from "../../kernel/scope";
import type { Storage } from "../../kernel/storage";
import { servicePointOf } from "../accounts";
import { isReadingOfJob } from "./job-readings";
import { meteringPhotosSetting } from "./settings";

/*
 * Photo evidence on readings (M-04, M-05, X-02, NF-24). While `metering.photos.required` is on, a reading a person enters
 * (source technician, office or customer) with no photo is accepted as usual and put in the exception queue as
 * READING_PHOTO_MISSING; nothing about `cleared`, flags or billing changes. The key is `reading-photo:<reading id>`, apart
 * from the review exception `reading:<id>`. A file that is not evidence of the reading counts as no photo. A named photo
 * whose bytes are not up yet (an offline phone sends the reading first) is checked again after `graceHours` by a delayed
 * job, and a photo that arrives later closes the item. Not asked for: imports and legacy readings, estimates, readings the
 * system makes (the relocation consumer, accepting a customer's reading in a disagreement; their callers say so) and replays
 * of a client id. A correction without its own photo inherits the evidence of the readings it replaces.
 */

export const missingPhotoKey = (readingId: string) => `reading-photo:${readingId}`;
const PERSON_SOURCES: readonly string[] = ["technician", "office", "customer"];

export async function readingPhotoRequired(tx: Transaction): Promise<boolean> {
  return (await readSetting(tx, meteringPhotosSetting)).value.required;
}

/** The photo that stands as evidence for a reading: its own, else that of the nearest reading it replaces. */
async function evidenceOf(tx: Transaction, readingId: string): Promise<{ fileId: string; readingId: string } | null> {
  let next: string | null = readingId;
  while (next) {
    const [row]: { id: string; photoFileId: string | null; replaces: string | null }[] = await tx
      .select({ id: reading.id, photoFileId: reading.photoFileId, replaces: reading.replacesReadingId })
      .from(reading)
      .where(eq(reading.id, next));
    if (!row) return null;
    if (row.photoFileId) return { fileId: row.photoFileId, readingId: row.id };
    next = row.replaces;
  }
  return null;
}

/**
 * Who reviews a reading nobody on the staff entered (a customer's, or one applied from a job by the system): a member holding
 * `readings:approve` whose scope covers the place, supervisors first. Null (the team queue) when there is none.
 */
async function reviewer(tx: Transaction, at: { areaId: string | null; routeId: string | null }): Promise<string | null> {
  const members = [...(await tx.execute<{ user_id: string; role: string }>(sql`select user_id, role from kernel.organization_member_roles() order by user_id`))];
  members.sort((a, b) => Number(parseRoles(b.role).includes("supervisor")) - Number(parseRoles(a.role).includes("supervisor")));
  const grants = await tx.select({ userId: memberPermission.userId, permission: memberPermission.permission }).from(memberPermission);
  for (const m of members) {
    if (!effectivePermissions(m.role, grants.filter((g) => g.userId === m.user_id).map((g) => g.permission)).has("readings:approve")) continue;
    const scope = await loadScope(tx, m.user_id);
    if (scope.kind === "all" || (at.areaId !== null && scope.areaIds.has(at.areaId)) || (at.routeId !== null && scope.routeIds.has(at.routeId))) return m.user_id;
  }
  return null;
}

type Place = { serial: string; areaId: string | null; routeId: string | null };
type Evidence = { fileId: string; readingId: string };

/** `none`: the file named is not evidence of the reading. `missing`: nothing was announced under that id (yet). */
async function photoState(tx: Transaction, found: Evidence): Promise<"missing" | "none" | "pending" | "uploaded"> {
  const record = await fileRecord(tx, found.fileId);
  if (!record) return "missing";
  if (!(await isEvidence(tx, record, found))) return "none";
  return record.status === "uploaded" ? "uploaded" : "pending";
}

async function raiseMissing(env: ActionEnv, row: { id: string; value: number }, at: Place, owner: string | null, why: "no_photo" | "other_file" | "never_arrived") {
  const text = {
    no_photo: { title: `No photo for reading ${row.value} on meter ${at.serial}`, detail: "The reading was accepted without a photo of the meter." },
    other_file: { title: `No photo for reading ${row.value} on meter ${at.serial}`, detail: "The file named as the photo of this reading belongs to something else, so it does not count." },
    never_arrived: { title: `The photo of reading ${row.value} on meter ${at.serial} never arrived`, detail: "The reading names a photo that was never uploaded." },
  }[why];
  await raiseException(env.tx, env.organizationId, {
    type: "READING_PHOTO_MISSING",
    source: "metering",
    title: text.title,
    detail: `${text.detail} Check it, then approve, correct or void it. The missing photo does not hold it from billing.`,
    subject: { kind: "reading", ref: row.id },
    areaId: at.areaId,
    routeId: at.routeId,
    ownerUserId: owner ?? (await reviewer(env.tx, at)),
    dedupeKey: missingPhotoKey(row.id),
  });
}

/**
 * Called once for every reading just appended; raises the exception when the rule asks for a photo and there is none, and
 * queues the later check while a named photo is not up yet (whether the rule is on is judged when that runs).
 */
export async function requirePhoto(env: ActionEnv, row: { id: string; value: number; source: string }, at: Place): Promise<void> {
  if (!PERSON_SOURCES.includes(row.source)) return;
  const setting = (await readSetting(env.tx, meteringPhotosSetting)).value;
  const found = await evidenceOf(env.tx, row.id);
  const state = found ? await photoState(env.tx, found) : null;
  if (state === null || state === "none") {
    if (setting.required) await raiseMissing(env, row, at, env.actor.userId, state === null ? "no_photo" : "other_file");
    return;
  }
  if (state === "uploaded") return;
  await enqueueJob(env.tx, env.organizationId, checkReadingPhotoJob, { readingId: row.id }, { idempotencyKey: missingPhotoKey(row.id), runAt: new Date(Date.now() + setting.graceHours * 3_600_000) });
}

/** The delayed check: the reading is still valid, the rule is on and its photo is still not there. */
async function checkReadingPhoto(env: ActionEnv, readingId: string) {
  if (!(await readingPhotoRequired(env.tx))) return { skipped: "photos are not required" };
  const [row] = await env.tx
    .select({ id: reading.id, value: reading.value, readerUserId: reading.readerUserId, servicePointId: reading.servicePointId, serial: meter.serial })
    .from(reading)
    .innerJoin(meter, eq(meter.id, reading.meterId))
    .where(eq(reading.id, readingId));
  const [status] = await env.tx.select({ status: readingStatus.status }).from(readingStatus).where(eq(readingStatus.readingId, readingId)).orderBy(desc(readingStatus.seq)).limit(1);
  if (!row || status?.status !== "valid") return { skipped: "the reading is no longer in use" };
  const found = await evidenceOf(env.tx, readingId);
  const state = found ? await photoState(env.tx, found) : null;
  if (state === "uploaded") return { photo: "uploaded" };
  const sp = await servicePointOf(env.tx, row.servicePointId);
  await raiseMissing(env, row, { serial: row.serial, areaId: sp?.areaId ?? null, routeId: sp?.routeId ?? null }, row.readerUserId, state === "none" ? "other_file" : "never_arrived");
  return { photo: "missing" };
}

export const checkReadingPhotoJob = defineJob({
  type: "metering.check_reading_photo",
  module: "metering",
  label: "Reading photo check",
  schema: z.object({ readingId: z.uuid() }),
  run: (ctx, { readingId }) => ctx.withTenant((tx) => checkReadingPhoto(systemEnv(tx, ctx.organizationId), readingId)),
});

/** The reading was reviewed (approved, voided, corrected or decided in a disagreement) or its photo arrived: nothing more is owed. Returns whether a check was still waiting. */
export async function resolveMissingPhoto(tx: Transaction, readingId: string, note: string): Promise<boolean> {
  await resolveByDedupeKey(tx, missingPhotoKey(readingId), note);
  return cancelQueuedJob(tx, checkReadingPhotoJob.type, missingPhotoKey(readingId), note);
}

/** A reviewer accepts a reading that is already cleared. True when that settled something: an open item, or a photo still awaited. */
export async function acceptMissingPhoto(tx: Transaction, readingId: string, note: string): Promise<boolean> {
  const open = (await openExceptionsByKey(tx, [missingPhotoKey(readingId)])).size > 0;
  const waiting = await resolveMissingPhoto(tx, readingId, note);
  if (open) return true;
  const found = waiting ? await evidenceOf(tx, readingId) : null;
  return found !== null && (await photoState(tx, found)) !== "uploaded";
}

/**
 * A file filed under a reading (or its visit) has arrived: closes the item, and drops the waiting check, of that reading and
 * of every correction after it whose evidence this file is.
 */
export async function photoArrived(tx: Transaction, readingId: string, fileId: string): Promise<void> {
  let next: string | undefined = readingId;
  while (next) {
    const found = await evidenceOf(tx, next);
    if (found?.fileId === fileId && (await photoState(tx, found)) === "uploaded") await resolveMissingPhoto(tx, next, "The photo arrived");
    const [successor]: { id: string }[] = await tx.select({ id: reading.id }).from(reading).where(eq(reading.replacesReadingId, next));
    next = successor?.id;
  }
}

export type ReadingPhoto =
  | { status: "none" }
  /** The reading names a photo whose bytes are not up yet (a device sends the reading first, then the file). */
  | { status: "pending"; fileId: string; inheritedFromReadingId: string | null }
  | { status: "uploaded"; fileId: string; inheritedFromReadingId: string | null; fileName: string; mimeType: string; url: string; latitude: number | null; longitude: number | null };

/**
 * The photo of a reading with a short-lived link. The caller has already decided the viewer may see the reading. The id on a
 * reading is client-supplied, so a link is given only for a file that is evidence of this reading (`isEvidence`). Any other
 * file reads as `none`.
 */
export async function readingPhoto(tx: Transaction, readingId: string, storage?: Storage): Promise<ReadingPhoto> {
  const found = await evidenceOf(tx, readingId);
  if (!found) return { status: "none" };
  const inheritedFromReadingId = found.readingId === readingId ? null : found.readingId;
  const state = await photoState(tx, found);
  if (state === "none") return { status: "none" };
  const link = state === "uploaded" ? (await fileLinks(tx, [found.fileId], storage)).get(found.fileId) : undefined;
  return link ? { status: "uploaded", fileId: found.fileId, inheritedFromReadingId, ...link } : { status: "pending", fileId: found.fileId, inheritedFromReadingId };
}

/** The reading a photo was named on, and the readings it replaced: a correction may name the photo of what it corrects. */
async function lineage(tx: Transaction, readingId: string) {
  const rows: { id: string; meterId: string; servicePointId: string; value: number; readerUserId: string | null; replaces: string | null }[] = [];
  let next: string | null = readingId;
  while (next) {
    const [row]: typeof rows = await tx
      .select({ id: reading.id, meterId: reading.meterId, servicePointId: reading.servicePointId, value: reading.value, readerUserId: reading.readerUserId, replaces: reading.replacesReadingId })
      .from(reading)
      .where(eq(reading.id, next));
    if (!row) break;
    rows.push(row);
    next = row.replaces;
  }
  return rows;
}

/**
 * Whether a file is evidence of a reading: attached to it, to the visit that recorded it or to the job it was made from, or
 * sent by a customer as the photo of a reading of the same meter. The same holds through the readings it replaced.
 */
async function isEvidence(tx: Transaction, record: { subjectKind: string; subjectId: string }, found: Evidence): Promise<boolean> {
  const rows = await lineage(tx, found.readingId);
  if (record.subjectKind === "reading") return rows.some((r) => r.id === record.subjectId);
  if (record.subjectKind === "reading_attempt") {
    const [visit] = await tx.select({ id: readAttempt.id }).from(readAttempt).where(and(inArray(readAttempt.readingId, rows.map((r) => r.id)), sql`${readAttempt.id}::text = ${record.subjectId}`));
    return Boolean(visit);
  }
  if (record.subjectKind === "work_order") {
    for (const r of rows) if (await isReadingOfJob(tx, record.subjectId, r)) return true;
    return false;
  }
  if (record.subjectKind !== CUSTOMER_UPLOAD_KIND || !rows[0]) return false;
  const [customer] = await tx
    .select({ id: reading.id })
    .from(reading)
    .where(and(eq(reading.photoFileId, found.fileId), eq(reading.source, "customer"), eq(reading.meterId, rows[0].meterId)));
  return Boolean(customer);
}
