import { file, type Transaction } from "@flowless/db";
import { FILE_MIME_TYPES, isPhoto } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, count, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { defaultStorage, type Storage } from "./storage";

/*
 * Photos from portal customers (Phase 9 P4: dial photos, complaint photos) through the same file service as staff (K-08). A
 * customer is not a user, so the uploader recorded on the file is their portal identity id, and every file sits under the
 * subject `portal_upload` whose subject id is that identity: a customer reaches only their own files, and the portal checks a
 * file id they quote (`uploadedPhoto`) before attaching it to a reading or complaint. Photos only, small, a bounded number.
 */

export const CUSTOMER_UPLOAD_KIND = "portal_upload";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 200;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const URL_SECONDS = 15 * 60;
const safeName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_");

export const customerAnnounceInput = z
  .object({
    id: z.uuid(),
    fileName: z.string().trim().min(1).max(200),
    mimeType: z.enum(FILE_MIME_TYPES).refine(isPhoto, "Only photos can be sent"),
    sizeBytes: z.number().int().min(1).max(MAX_BYTES),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    capturedAt: z.date().optional(),
  })
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), "Give both latitude and longitude, or neither");

/** Announces a photo and returns where to PUT the bytes. Repeating the same id returns the same file (a fresh URL while the bytes are missing). */
export async function announceCustomerPhoto(ctx: { tx: Transaction; organizationId: string; identityId: string; storage?: Storage | undefined }, input: z.infer<typeof customerAnnounceInput>) {
  const storage = ctx.storage ?? defaultStorage();
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`file:${ctx.organizationId}:${CUSTOMER_UPLOAD_KIND}:${ctx.identityId}`}, 0))`);
  const [existing] = await ctx.tx.select().from(file).where(eq(file.id, input.id));
  let row = existing;
  if (row) {
    if (row.subjectKind !== CUSTOMER_UPLOAD_KIND || row.subjectId !== ctx.identityId) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
    if (row.status === "pending") row = (await ctx.tx.update(file).set({ announcedAt: new Date() }).where(eq(file.id, row.id)).returning())[0] ?? row;
  } else {
    const mine = and(eq(file.subjectKind, CUSTOMER_UPLOAD_KIND), eq(file.subjectId, ctx.identityId));
    const expired = await ctx.tx.delete(file).where(and(mine, eq(file.status, "pending"), lt(file.announcedAt, new Date(Date.now() - PENDING_TTL_MS)))).returning({ key: file.storageKey });
    const [counted] = await ctx.tx.select({ n: count() }).from(file).where(mine);
    if ((counted?.n ?? 0) >= MAX_FILES) throw new TRPCError({ code: "BAD_REQUEST", message: "Too many photos have been sent from this account" });
    const [inserted] = await ctx.tx
      .insert(file)
      .values({
        id: input.id,
        organizationId: ctx.organizationId,
        subjectKind: CUSTOMER_UPLOAD_KIND,
        subjectId: ctx.identityId,
        fileName: input.fileName,
        storageKey: `${ctx.organizationId}/${CUSTOMER_UPLOAD_KIND}/${ctx.identityId}/${input.id}/${safeName(input.fileName)}`,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        capturedAt: input.capturedAt ?? null,
        uploadedByUserId: ctx.identityId,
      })
      .onConflictDoNothing()
      .returning();
    if (!inserted) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
    row = inserted;
    await Promise.all(expired.map((e) => storage.delete(e.key).catch(() => undefined)));
  }
  const upload = row.status === "pending" ? await storage.presignPut(row.storageKey, { mimeType: row.mimeType, sizeBytes: row.sizeBytes, expiresInSec: URL_SECONDS }) : null;
  return { file: { id: row.id, fileName: row.fileName, mimeType: row.mimeType, sizeBytes: row.sizeBytes, status: row.status }, upload };
}

/** The customer says the bytes are up; storage is checked before it is believed. */
export async function confirmCustomerPhoto(ctx: { tx: Transaction; identityId: string; storage?: Storage | undefined }, id: string) {
  const storage = ctx.storage ?? defaultStorage();
  const [row] = await ctx.tx.select().from(file).where(and(eq(file.id, id), eq(file.subjectKind, CUSTOMER_UPLOAD_KIND), eq(file.subjectId, ctx.identityId)));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "That photo was not found" });
  if (row.status === "uploaded") return { id, problem: null };
  const stored = await storage.head(row.storageKey);
  if (!stored) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The photo hasn't finished uploading" });
  if (stored.sizeBytes !== row.sizeBytes) {
    await storage.delete(row.storageKey).catch(() => undefined);
    await ctx.tx.delete(file).where(eq(file.id, row.id));
    return { id: null, problem: "The uploaded photo doesn't match what was announced. Send it again." };
  }
  await ctx.tx.update(file).set({ status: "uploaded", uploadedAt: new Date() }).where(eq(file.id, row.id));
  return { id, problem: null };
}

/** Which of these file ids are uploaded photos of this identity (a customer may only attach their own). */
export async function ownUploadedPhotos(tx: Transaction, identityId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ id: file.id })
    .from(file)
    .where(and(inArray(file.id, [...ids]), eq(file.subjectKind, CUSTOMER_UPLOAD_KIND), eq(file.subjectId, identityId), eq(file.status, "uploaded")));
  return new Set(rows.map((r) => r.id));
}

/** What the file service knows of one file id: where it is attached and whether the bytes are up. Null before it is announced. */
export async function fileRecord(tx: Transaction, id: string) {
  const [row] = await tx.select({ subjectKind: file.subjectKind, subjectId: file.subjectId, status: file.status }).from(file).where(eq(file.id, id));
  return row ?? null;
}

/** Short-lived download links for uploaded files by id (the caller has already decided the viewer may see them). */
export async function fileLinks(tx: Transaction, ids: readonly string[], storage: Storage = defaultStorage()) {
  if (ids.length === 0) return new Map<string, { fileName: string; mimeType: string; url: string; latitude: number | null; longitude: number | null }>();
  const rows = await tx.select().from(file).where(and(inArray(file.id, [...ids]), eq(file.status, "uploaded")));
  const out = new Map<string, { fileName: string; mimeType: string; url: string; latitude: number | null; longitude: number | null }>();
  for (const r of rows) out.set(r.id, { fileName: r.fileName, mimeType: r.mimeType, url: await storage.presignGet(r.storageKey, URL_SECONDS), latitude: r.latitude, longitude: r.longitude });
  return out;
}
