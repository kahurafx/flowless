import type { Transaction } from "@flowless/db";
import { complaint, complaintEvent, customerIdentity } from "@flowless/db/schema/portal";
import { COMPLAINT_STATUSES, type ComplaintStatus } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import type { Storage } from "../../kernel/storage";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { fileLinks, ownUploadedPhotos } from "../../kernel/customer-files";
import { assignByDedupeKey, openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { notify } from "../../kernel/notification-store";
import { portalCustomers } from "../accounts";
import { inScope, scopesOf, notFound, type CustomerCtx } from "./customer";
import { complaintsSetting } from "./settings";

/*
 * Customer complaints (Phase 9 P4, U-01). The portal owns them: nothing else in the platform is a complaint, and a dispute
 * (Collections, D-04) links to one by id through `linkComplaintCase`. The `complaint` row is the original and never changes. The
 * timeline is insert-only `complaint_event` rows: the status is the newest status event, the assignee the newest assignment, so
 * nothing is edited and everything has an actor and a time. Staff see internal notes; the customer does not.
 *   open -> in_progress | resolved | closed;  in_progress -> open | resolved | closed;  resolved -> open | in_progress | closed;  closed -> (end)
 * A customer's follow-up on a resolved complaint reopens it. While a complaint is open it is a visible exception (COMPLAINT_OPEN,
 * owner the assignee, unassigned = the team queue, age from the raise time), plus a second one when it is overdue.
 */

export const COMPLAINT_MOVES: Record<ComplaintStatus, readonly ComplaintStatus[]> = {
  open: ["in_progress", "resolved", "closed"],
  in_progress: ["open", "resolved", "closed"],
  resolved: ["open", "in_progress", "closed"],
  closed: [],
};

const STATUS_WORDS: Record<ComplaintStatus, string> = { open: "received", in_progress: "being handled", resolved: "resolved", closed: "closed" };
export const COMPLAINT_TEMPLATE = "portal.complaint_update";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newReference = () => `CP-${Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
const fileIds = z.array(z.uuid()).max(5).default([]);
const text = z.string().trim().min(1).max(2000);

export const createInput = z.object({
  /** Minted by the device: repeating it returns the same complaint. */
  id: z.uuid(),
  category: z.string().trim().min(1).max(40),
  accountId: z.uuid().optional(),
  body: text,
  fileIds,
});
export const noteInput = z.object({ id: z.uuid(), body: text, fileIds });

type EventRow = typeof complaintEvent.$inferSelect;
type ComplaintRow = typeof complaint.$inferSelect;

export interface Derived {
  status: ComplaintStatus;
  assigneeUserId: string | null;
  statusAt: Date;
  links: { kind: string; ref: string }[];
}

/** The state of a complaint, derived from its events. */
export function derive(row: ComplaintRow, events: readonly EventRow[]): Derived {
  let status: ComplaintStatus = "open";
  let statusAt = row.createdAt;
  let assigneeUserId: string | null = null;
  const links: { kind: string; ref: string }[] = [];
  for (const e of events) {
    if (e.kind === "status" && e.status) {
      status = e.status;
      statusAt = e.createdAt;
    } else if (e.kind === "assigned") assigneeUserId = e.assigneeUserId;
    else if (e.kind === "linked" && e.linkKind && e.linkRef) links.push({ kind: e.linkKind, ref: e.linkRef });
  }
  return { status, assigneeUserId, statusAt, links };
}

/** Overdue: nobody has taken it within the setting's hours, or it is still unresolved after its days. Pure. */
export function overdueReason(d: Derived, createdAt: Date, now: Date, rules: { assignWithinHours: number; resolveWithinDays: number }): "unassigned" | "unresolved" | null {
  if (d.status === "resolved" || d.status === "closed") return null;
  if (now.getTime() - createdAt.getTime() > rules.resolveWithinDays * DAY_MS) return "unresolved";
  if (!d.assigneeUserId && now.getTime() - createdAt.getTime() > rules.assignWithinHours * HOUR_MS) return "unassigned";
  return null;
}

async function eventsOf(tx: Transaction, ids: readonly string[]): Promise<Map<string, EventRow[]>> {
  const out = new Map<string, EventRow[]>();
  if (ids.length === 0) return out;
  const rows = await tx.select().from(complaintEvent).where(inArray(complaintEvent.complaintId, [...ids])).orderBy(asc(complaintEvent.seq));
  for (const r of rows) out.set(r.complaintId, [...(out.get(r.complaintId) ?? []), r]);
  return out;
}

const key = (id: string) => `complaint:${id}`;
const overdueKey = (id: string) => `complaint-overdue:${id}`;

async function addEvent(tx: Transaction, organizationId: string, e: Omit<typeof complaintEvent.$inferInsert, "organizationId">) {
  const [row] = await tx.insert(complaintEvent).values({ organizationId, ...e }).returning();
  return row!;
}

/* ---------- customer side ---------- */

export async function complaintCategories(ctx: CustomerCtx) {
  return (await ctx.config(complaintsSetting)).categories;
}

const fingerprint = (i: { category: string; accountId?: string | undefined; body: string }) => createHash("sha256").update(JSON.stringify([i.category, i.accountId ?? null, i.body])).digest("hex");

export async function createComplaint(ctx: CustomerCtx, input: z.infer<typeof createInput>) {
  const settings = await ctx.config(complaintsSetting);
  if (!settings.categories.some((c) => c.key === input.category)) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose one of the listed categories" });
  const identityId = ctx.customer.identityId;
  const print = fingerprint(input);
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`portal.complaint:${ctx.organizationId}:${input.id}`}, 0))`);
  const [earlier] = await ctx.tx.select().from(complaint).where(eq(complaint.id, input.id));
  if (earlier) {
    if (earlier.identityId !== identityId || earlier.fingerprint !== print) throw new TRPCError({ code: "CONFLICT", message: "That id was already used for a different complaint" });
    return { ...(await customerView(ctx, earlier)), replayed: true };
  }
  const [sent] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(complaint).where(and(eq(complaint.identityId, identityId), gt(complaint.createdAt, new Date(Date.now() - DAY_MS))));
  if ((sent?.n ?? 0) >= settings.perDayLimit) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "You have sent several complaints today. We will deal with them first." });
  let customerId = ctx.customer.customerIds[0];
  if (input.accountId) {
    const scope = inScope(await scopesOf(ctx), input.accountId);
    if (!scope.current) throw notFound("That account");
    customerId = scope.customerIds[0];
  }
  if (!customerId) throw new TRPCError({ code: "BAD_REQUEST", message: "There is no customer on this sign-in to complain for" });
  if (input.fileIds.length && (await ownUploadedPhotos(ctx.tx, identityId, input.fileIds)).size !== new Set(input.fileIds).size) throw new TRPCError({ code: "BAD_REQUEST", message: "A photo was not found. Send it again." });

  let reference = newReference();
  for (let i = 0; i < 5; i++) {
    const [taken] = await ctx.tx.select({ id: complaint.id }).from(complaint).where(eq(complaint.reference, reference));
    if (!taken) break;
    reference = newReference();
  }
  const [row] = await ctx.tx.insert(complaint).values({ id: input.id, organizationId: ctx.organizationId, reference, identityId, customerId, accountId: input.accountId ?? null, category: input.category, body: input.body, fingerprint: print }).returning();
  await addEvent(ctx.tx, ctx.organizationId, { complaintId: row!.id, kind: "created", actorKind: "customer", actorRef: identityId, body: input.body, fileIds: input.fileIds });
  await addEvent(ctx.tx, ctx.organizationId, { complaintId: row!.id, kind: "status", actorKind: "system", status: "open", body: "" });
  await raiseException(ctx.tx, ctx.organizationId, {
    type: "COMPLAINT_OPEN",
    source: "portal",
    title: `Complaint ${reference}: ${settings.categories.find((c) => c.key === input.category)?.label ?? input.category}`,
    detail: input.body.slice(0, 300),
    subject: { kind: "complaint", ref: row!.id },
    ownerUserId: null,
    dedupeKey: key(row!.id),
  });
  await ctx.audit({ action: "portal.complaint_created", subjectType: "complaint", subjectId: row!.id, after: { reference, category: input.category, accountId: input.accountId ?? null, photos: input.fileIds.length } });
  return { ...(await customerView(ctx, row!)), replayed: false };
}

async function customerRow(ctx: CustomerCtx, id: string): Promise<ComplaintRow> {
  const [row] = await ctx.tx.select().from(complaint).where(and(eq(complaint.id, id), inArray(complaint.customerId, [...ctx.customer.customerIds])));
  if (!row) throw notFound("That complaint");
  return row;
}

async function customerView(ctx: CustomerCtx, row: ComplaintRow) {
  const events = (await eventsOf(ctx.tx, [row.id])).get(row.id) ?? [];
  return presentForCustomer(row, events);
}

function presentForCustomer(row: ComplaintRow, events: readonly EventRow[]) {
  const d = derive(row, events);
  return {
    id: row.id,
    reference: row.reference,
    category: row.category,
    accountId: row.accountId,
    body: row.body,
    createdAt: row.createdAt,
    status: d.status,
    statusText: STATUS_WORDS[d.status],
    timeline: events
      .filter((e) => e.visibleToCustomer && (e.kind === "created" || e.kind === "note" || e.kind === "response" || e.kind === "status"))
      .map((e) => ({ at: e.createdAt, kind: e.kind, by: e.actorKind === "customer" ? ("you" as const) : ("utility" as const), body: e.kind === "status" ? `${STATUS_WORDS[e.status!]}${e.body ? `: ${e.body}` : ""}` : e.body, fileIds: e.fileIds })),
  };
}

export async function listMyComplaints(ctx: CustomerCtx, input: { limit: number }) {
  if (ctx.customer.customerIds.length === 0) return [];
  const rows = await ctx.tx.select().from(complaint).where(inArray(complaint.customerId, [...ctx.customer.customerIds])).orderBy(desc(complaint.createdAt)).limit(input.limit);
  const events = await eventsOf(ctx.tx, rows.map((r) => r.id));
  return rows.map((r) => {
    const v = presentForCustomer(r, events.get(r.id) ?? []);
    return { id: v.id, reference: v.reference, category: v.category, accountId: v.accountId, createdAt: v.createdAt, status: v.status, statusText: v.statusText };
  });
}

export const getMyComplaint = async (ctx: CustomerCtx, id: string) => customerView(ctx, await customerRow(ctx, id));

/** A follow-up from the customer. A resolved complaint reopens; a closed one cannot be added to (they start a new one). */
export async function addCustomerNote(ctx: CustomerCtx, input: z.infer<typeof noteInput>) {
  const row = await customerRow(ctx, input.id);
  const state = derive(row, (await eventsOf(ctx.tx, [row.id])).get(row.id) ?? []);
  if (state.status === "closed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This complaint is closed. Please send a new one." });
  if (input.fileIds.length && (await ownUploadedPhotos(ctx.tx, ctx.customer.identityId, input.fileIds)).size !== new Set(input.fileIds).size) throw new TRPCError({ code: "BAD_REQUEST", message: "A photo was not found. Send it again." });
  await addEvent(ctx.tx, ctx.organizationId, { complaintId: row.id, kind: "note", actorKind: "customer", actorRef: ctx.customer.identityId, body: input.body, fileIds: input.fileIds });
  if (state.status === "resolved") {
    await addEvent(ctx.tx, ctx.organizationId, { complaintId: row.id, kind: "status", actorKind: "system", status: "open", body: "Reopened by the customer's follow-up" });
    await raiseException(ctx.tx, ctx.organizationId, { type: "COMPLAINT_OPEN", source: "portal", title: `Complaint ${row.reference} reopened`, detail: input.body.slice(0, 300), subject: { kind: "complaint", ref: row.id }, ownerUserId: state.assigneeUserId, dedupeKey: key(row.id) });
  }
  await ctx.audit({ action: "portal.complaint_note", subjectType: "complaint", subjectId: row.id, after: { reopened: state.status === "resolved" } });
  return getMyComplaint(ctx, row.id);
}

/* ---------- staff side ---------- */

export const staffListInput = z.object({
  status: z.enum(COMPLAINT_STATUSES).optional(),
  assigneeUserId: z.uuid().optional(),
  unassigned: z.boolean().optional(),
  overdue: z.boolean().optional(),
  accountId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

async function presentForStaff(tx: Transaction, rows: readonly ComplaintRow[], config: { assignWithinHours: number; resolveWithinDays: number }) {
  const events = await eventsOf(tx, rows.map((r) => r.id));
  const customers = new Map((await portalCustomers(tx, [...new Set(rows.map((r) => r.customerId))])).map((c) => [c.id, c.name]));
  const now = new Date();
  return rows.map((r) => {
    const ev = events.get(r.id) ?? [];
    const d = derive(r, ev);
    return {
      id: r.id,
      reference: r.reference,
      category: r.category,
      customerId: r.customerId,
      customerName: customers.get(r.customerId) ?? null,
      accountId: r.accountId,
      body: r.body,
      createdAt: r.createdAt,
      ageHours: Math.floor((now.getTime() - r.createdAt.getTime()) / HOUR_MS),
      status: d.status,
      assigneeUserId: d.assigneeUserId,
      overdue: overdueReason(d, r.createdAt, now, config),
      links: d.links,
      timeline: ev.map((e) => ({ seq: e.seq, at: e.createdAt, kind: e.kind, actorKind: e.actorKind, actorRef: e.actorRef, status: e.status, assigneeUserId: e.assigneeUserId, body: e.body, internal: !e.visibleToCustomer, fileIds: e.fileIds, linkKind: e.linkKind, linkRef: e.linkRef })),
    };
  });
}

/** Raises the overdue exception once per overdue complaint (owner the assignee) and clears it when the complaint is done. */
async function flagOverdue(env: ActionEnv, views: Awaited<ReturnType<typeof presentForStaff>>) {
  const open = await openDedupeKeys(env.tx, "complaint-overdue:");
  for (const v of views) {
    const k = overdueKey(v.id);
    if (v.overdue && !open.has(k)) {
      await raiseException(env.tx, env.organizationId, { type: "COMPLAINT_OPEN", source: "portal", title: `Overdue complaint ${v.reference} (${v.overdue})`, detail: v.body.slice(0, 300), subject: { kind: "complaint", ref: v.id }, ownerUserId: v.assigneeUserId, dedupeKey: k });
    } else if (!v.overdue && open.has(k)) await resolveByDedupeKey(env.tx, k, "No longer overdue");
  }
}

export async function listComplaints(env: ActionEnv, input: z.infer<typeof staffListInput>) {
  const config = await readConfig(env.tx);
  const rows = await env.tx.select().from(complaint).where(input.accountId ? eq(complaint.accountId, input.accountId) : undefined).orderBy(desc(complaint.createdAt)).limit(500);
  const views = await presentForStaff(env.tx, rows, config);
  await flagOverdue(env, views);
  return views
    .filter((v) => (!input.status || v.status === input.status) && (!input.assigneeUserId || v.assigneeUserId === input.assigneeUserId) && (!input.unassigned || !v.assigneeUserId) && (!input.overdue || v.overdue))
    .slice(0, input.limit)
    .map((v) => ({ ...v, timeline: undefined }));
}

async function readConfig(tx: Transaction) {
  const s = (await readSetting(tx, complaintsSetting)).value;
  return { assignWithinHours: s.assignWithinHours, resolveWithinDays: s.resolveWithinDays };
}

async function load(tx: Transaction, id: string) {
  const [row] = await tx.select().from(complaint).where(eq(complaint.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Complaint not found" });
  return row;
}

export async function getComplaint(env: ActionEnv, id: string) {
  const row = await load(env.tx, id);
  const [view] = await presentForStaff(env.tx, [row], await readConfig(env.tx));
  await flagOverdue(env, [view!]);
  return view!;
}

async function tellCustomer(tx: Transaction, organizationId: string, row: ComplaintRow, eventSeq: number, status: ComplaintStatus, message: string) {
  const [identity] = await tx.select({ phone: customerIdentity.phone }).from(customerIdentity).where(eq(customerIdentity.id, row.identityId));
  if (!identity) return;
  await notify(tx, organizationId, {
    to: { phone: identity.phone },
    channels: ["sms"],
    topic: COMPLAINT_TEMPLATE,
    title: "Complaint update",
    template: COMPLAINT_TEMPLATE,
    data: { reference: row.reference, status: STATUS_WORDS[status], message: message.slice(0, 200) },
    dedupeKey: `portal.complaint:${row.id}:${eventSeq}`,
  });
}

export const assignInput = z.object({ id: z.uuid(), userId: z.uuid().nullable() });
export const respondInput = z.object({ id: z.uuid(), body: text, internal: z.boolean().default(false) });
export const statusInput = z.object({ id: z.uuid(), status: z.enum(COMPLAINT_STATUSES), body: z.string().trim().max(2000).default("") });

export async function assignComplaint(env: UserActionEnv, input: z.infer<typeof assignInput>) {
  const row = await load(env.tx, input.id);
  const d = derive(row, (await eventsOf(env.tx, [row.id])).get(row.id) ?? []);
  if (d.status === "closed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This complaint is closed" });
  if (d.assigneeUserId === input.userId) return { id: row.id, assigneeUserId: d.assigneeUserId, replayed: true };
  if (input.userId) {
    const [m] = await env.tx.execute<{ ok: boolean }>(sql`select kernel.is_member(${env.organizationId}::uuid, ${input.userId}::uuid) as ok`);
    if (!m?.ok) throw new TRPCError({ code: "BAD_REQUEST", message: "That person is not a member of this organization" });
  }
  await addEvent(env.tx, env.organizationId, { complaintId: row.id, kind: "assigned", actorKind: "staff", actorRef: env.actor.userId, assigneeUserId: input.userId, body: "", visibleToCustomer: false });
  await assignByDedupeKey(env.tx, key(row.id), input.userId);
  await assignByDedupeKey(env.tx, overdueKey(row.id), input.userId);
  await env.audit({ action: "portal.complaint_assign", subjectType: "complaint", subjectId: row.id, before: { assignee: d.assigneeUserId }, after: { assignee: input.userId } });
  return { id: row.id, assigneeUserId: input.userId, replayed: false };
}

/** A reply the customer sees (or an internal note they do not). A public reply is texted to them once. */
export async function respondToComplaint(env: UserActionEnv, input: z.infer<typeof respondInput>) {
  const row = await load(env.tx, input.id);
  const d = derive(row, (await eventsOf(env.tx, [row.id])).get(row.id) ?? []);
  if (d.status === "closed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This complaint is closed" });
  const e = await addEvent(env.tx, env.organizationId, { complaintId: row.id, kind: input.internal ? "note" : "response", actorKind: "staff", actorRef: env.actor.userId, body: input.body, visibleToCustomer: !input.internal });
  if (!input.internal) await tellCustomer(env.tx, env.organizationId, row, e.seq, d.status, input.body);
  await env.audit({ action: "portal.complaint_respond", subjectType: "complaint", subjectId: row.id, after: { internal: input.internal } });
  return { id: row.id, seq: e.seq };
}

/** Moves the complaint along its status machine (with the reply the customer reads, if any). Resolving or closing ends its exceptions. */
export async function moveComplaint(env: UserActionEnv, input: z.infer<typeof statusInput>) {
  const row = await load(env.tx, input.id);
  const d = derive(row, (await eventsOf(env.tx, [row.id])).get(row.id) ?? []);
  if (d.status === input.status) return { id: row.id, status: d.status, replayed: true };
  if (!COMPLAINT_MOVES[d.status].includes(input.status)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `A ${d.status.replace("_", " ")} complaint cannot become ${input.status.replace("_", " ")}` });
  if (input.status === "resolved" && input.body.length < 3) throw new TRPCError({ code: "BAD_REQUEST", message: "Tell the customer what was done" });
  const e = await addEvent(env.tx, env.organizationId, { complaintId: row.id, kind: "status", actorKind: "staff", actorRef: env.actor.userId, status: input.status, body: input.body });
  if (input.status === "resolved" || input.status === "closed") {
    await resolveByDedupeKey(env.tx, key(row.id), `Complaint ${input.status}`);
    await resolveByDedupeKey(env.tx, overdueKey(row.id), `Complaint ${input.status}`);
  } else if (d.status === "resolved") {
    await raiseException(env.tx, env.organizationId, { type: "COMPLAINT_OPEN", source: "portal", title: `Complaint ${row.reference} reopened`, detail: input.body.slice(0, 300), subject: { kind: "complaint", ref: row.id }, ownerUserId: d.assigneeUserId, dedupeKey: key(row.id) });
  }
  await tellCustomer(env.tx, env.organizationId, row, e.seq, input.status, input.body);
  await env.audit({ action: "portal.complaint_status", subjectType: "complaint", subjectId: row.id, before: { status: d.status }, after: { status: input.status }, reason: input.body || undefined });
  return { id: row.id, status: input.status, replayed: false };
}

/* ---------- published (Phase 10: a dispute, D-04, carries a complaint on) ---------- */

/** Records that a case in another module (a dispute, a work order) carries this complaint on. Idempotent per kind and reference. */
export async function linkComplaintCase(env: ActionEnv, input: { complaintId: string; kind: string; ref: string }) {
  const row = await load(env.tx, input.complaintId);
  const d = derive(row, (await eventsOf(env.tx, [row.id])).get(row.id) ?? []);
  if (d.links.some((l) => l.kind === input.kind && l.ref === input.ref)) return { linked: false as const };
  await addEvent(env.tx, env.organizationId, { complaintId: row.id, kind: "linked", actorKind: env.actor.userId ? "staff" : "system", actorRef: env.actor.userId, linkKind: input.kind, linkRef: input.ref, body: "", visibleToCustomer: false });
  await env.audit({ action: "portal.complaint_linked", subjectType: "complaint", subjectId: row.id, after: { kind: input.kind, ref: input.ref } });
  return { linked: true as const };
}

export const linkInput = z.object({ complaintId: z.uuid(), kind: z.string().trim().min(1).max(40), ref: z.string().trim().min(1).max(200) });

/** Staff-side link (a dispute or work order screen records that it carries this complaint on). Same rules as the published function. */
export const linkCaseByStaff = (env: UserActionEnv, input: z.infer<typeof linkInput>) => linkComplaintCase(env, input);

/** Download links for the photos on a complaint's timeline (staff only; the customer's own uploads, short-lived). */
export async function complaintPhotos(env: ActionEnv, id: string, storage?: Storage) {
  const row = await load(env.tx, id);
  const events = (await eventsOf(env.tx, [row.id])).get(row.id) ?? [];
  const ids = [...new Set(events.flatMap((e) => e.fileIds))];
  const own = await ownUploadedPhotos(env.tx, row.identityId, ids);
  const links = await fileLinks(env.tx, [...own], storage);
  return [...links].map(([fileId, l]) => ({ fileId, fileName: l.fileName, mimeType: l.mimeType, url: l.url }));
}

/** What another module may know of a complaint: its reference, category, account, customer, status and links. */
export async function complaintSummary(tx: Transaction, id: string) {
  const [row] = await tx.select().from(complaint).where(eq(complaint.id, id));
  if (!row) return null;
  const d = derive(row, (await eventsOf(tx, [row.id])).get(row.id) ?? []);
  return { id: row.id, reference: row.reference, category: row.category, customerId: row.customerId, accountId: row.accountId, status: d.status, links: d.links };
}
