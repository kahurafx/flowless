import { memberPermission, type Transaction } from "@flowless/db";
import { readAttempt, reading } from "@flowless/db/schema/metering";
import { effectivePermissions, parseRoles } from "@flowless/shared-types";
import { and, eq, sql } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { CUSTOMER_UPLOAD_KIND, fileLinks, fileRecord } from "../../kernel/customer-files";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { loadScope } from "../../kernel/scope";
import type { Storage } from "../../kernel/storage";
import { meteringPhotosSetting } from "./settings";

/*
 * Photo evidence on readings (M-04, M-05, X-02, NF-24). While `metering.photos.required` is on, a reading a person enters
 * (source technician, office or customer) with no photo is accepted as usual and put in the exception queue as
 * READING_PHOTO_MISSING; nothing about `cleared`, flags or billing changes. The key is `reading-photo:<reading id>`, apart
 * from the review exception `reading:<id>`. Not asked for: imports and legacy readings, estimates, readings the system makes
 * (the relocation consumer, accepting a customer's reading in a disagreement; their callers say so) and replays of a client id.
 * A correction without its own photo inherits the evidence of the readings it replaces.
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

/** Called once for every reading just appended; raises the exception when the rule asks for a photo and there is none. */
export async function requirePhoto(
  env: ActionEnv,
  row: { id: string; value: number; source: string; photoFileId: string | null },
  at: { serial: string; areaId: string | null; routeId: string | null },
): Promise<void> {
  if (!PERSON_SOURCES.includes(row.source) || row.photoFileId) return;
  if (!(await readingPhotoRequired(env.tx)) || (await evidenceOf(env.tx, row.id))) return;
  await raiseException(env.tx, env.organizationId, {
    type: "READING_PHOTO_MISSING",
    source: "metering",
    title: `No photo for reading ${row.value} on meter ${at.serial}`,
    detail: "The reading was accepted without a photo of the meter. Check it, then approve, correct or void it. The missing photo does not hold it from billing.",
    subject: { kind: "reading", ref: row.id },
    areaId: at.areaId,
    routeId: at.routeId,
    ownerUserId: env.actor.userId ?? (await reviewer(env.tx, at)),
    dedupeKey: missingPhotoKey(row.id),
  });
}

/** The reading was reviewed (approved, voided, corrected or decided in a disagreement): its missing-photo item is done. */
export const resolveMissingPhoto = (tx: Transaction, readingId: string, note: string) => resolveByDedupeKey(tx, missingPhotoKey(readingId), note);

export type ReadingPhoto =
  | { status: "none" }
  /** The reading names a photo whose bytes are not up yet (a device sends the reading first, then the file). */
  | { status: "pending"; fileId: string; inheritedFromReadingId: string | null }
  | { status: "uploaded"; fileId: string; inheritedFromReadingId: string | null; fileName: string; mimeType: string; url: string; latitude: number | null; longitude: number | null };

/**
 * The photo of a reading with a short-lived link. The caller has already decided the viewer may see the reading. The id on a
 * reading is client-supplied, so a link is given only for a file that is evidence of this reading: attached to it, to the visit
 * that recorded it, or sent by a customer as the photo of a reading of the same meter. Any other file reads as `none`.
 */
export async function readingPhoto(tx: Transaction, readingId: string, storage?: Storage): Promise<ReadingPhoto> {
  const found = await evidenceOf(tx, readingId);
  if (!found) return { status: "none" };
  const inheritedFromReadingId = found.readingId === readingId ? null : found.readingId;
  const record = await fileRecord(tx, found.fileId);
  if (!record) return { status: "pending", fileId: found.fileId, inheritedFromReadingId };
  if (!(await isEvidence(tx, record, found))) return { status: "none" };
  const link = record.status === "uploaded" ? (await fileLinks(tx, [found.fileId], storage)).get(found.fileId) : undefined;
  return link ? { status: "uploaded", fileId: found.fileId, inheritedFromReadingId, ...link } : { status: "pending", fileId: found.fileId, inheritedFromReadingId };
}

async function isEvidence(tx: Transaction, record: { subjectKind: string; subjectId: string }, found: { fileId: string; readingId: string }): Promise<boolean> {
  if (record.subjectKind === "reading") return record.subjectId === found.readingId;
  if (record.subjectKind === "reading_attempt") {
    const [visit] = await tx.select({ id: readAttempt.id }).from(readAttempt).where(and(eq(readAttempt.readingId, found.readingId), sql`${readAttempt.id}::text = ${record.subjectId}`));
    return Boolean(visit);
  }
  if (record.subjectKind !== CUSTOMER_UPLOAD_KIND) return false;
  const [customer] = await tx
    .select({ id: reading.id })
    .from(reading)
    .where(and(eq(reading.photoFileId, found.fileId), eq(reading.source, "customer"), sql`${reading.meterId} = (select r.meter_id from metering.reading r where r.id = ${found.readingId})`));
  return Boolean(customer);
}
