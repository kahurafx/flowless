import type { Transaction } from "@flowless/db";
import { commitment, commitmentEvent, commitmentInstallment } from "@flowless/db/schema/collections";
import { COMMITMENT_STATUSES, type CommitmentStatus } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { tidy } from "../../kernel/text";
import { accountStatusOf } from "../accounts";
import { accountBalance, paymentsReceived } from "../billing";
import { todayOf } from "./common";
import { commitmentClosed, commitmentCreated, commitmentDefaulted } from "./events";
import { commitmentsSetting } from "./settings";
import { goodStanding, scheduleProblems, standingOf, statusOf, type InstallmentTerm, type Standing } from "./standing";

/*
 * Commitments (D-02). Terms are insert-only (the commitment, its installments); the history is the
 * `commitment_event` log. The status is derived from the log and whether the commitment is in good standing is
 * derived from the schedule, the payments Billing says were received since it started (reversed payments no
 * longer count) and today. The daily job writes `defaulted` once, naming the first installment missed.
 */

type CommitmentRow = typeof commitment.$inferSelect;
type EventRow = typeof commitmentEvent.$inferSelect;
type InstallmentRow = typeof commitmentInstallment.$inferSelect;

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
const money = z.bigint().positive();
const day = z.iso.date();

export const commitmentCreateInput = z.object({
  /** Client-minted: the same id again returns the first commitment. */
  id: z.uuid(),
  accountId: z.uuid(),
  kind: z.string().trim().min(1).max(40),
  total: money,
  /** Payments from this day count against the schedule; default today. */
  startsOn: day.optional(),
  installments: z.array(z.object({ dueOn: day, amount: money })).min(1).max(60),
  note: z.string().trim().max(500).optional(),
});

export const commitmentFilter = z.object({
  accountId: z.uuid().optional(),
  status: z.enum(COMMITMENT_STATUSES).optional(),
  /** Active and in good standing (the ones that shield an account from disconnection). */
  inGoodStanding: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

interface Loaded {
  row: CommitmentRow;
  installments: InstallmentRow[];
  events: EventRow[];
}

async function loadMany(tx: Transaction, rows: CommitmentRow[]): Promise<Loaded[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const installments = await tx.select().from(commitmentInstallment).where(inArray(commitmentInstallment.commitmentId, ids)).orderBy(asc(commitmentInstallment.no));
  const events = await tx.select().from(commitmentEvent).where(inArray(commitmentEvent.commitmentId, ids)).orderBy(asc(commitmentEvent.seq));
  return rows.map((row) => ({ row, installments: installments.filter((i) => i.commitmentId === row.id), events: events.filter((e) => e.commitmentId === row.id) }));
}

const terms = (l: Loaded): InstallmentTerm[] => l.installments.map((i) => ({ no: i.no, dueOn: i.dueOn, amount: i.amount }));

/** Standing of each loaded commitment, with one Billing read for all of them. */
async function standings(tx: Transaction, loaded: Loaded[], today: string, graceDays: number): Promise<Map<string, Standing>> {
  const out = new Map<string, Standing>();
  if (loaded.length === 0) return out;
  const from = loaded.map((l) => l.row.startsOn).sort()[0]!;
  const received = await paymentsReceived(tx, { accountIds: [...new Set(loaded.map((l) => l.row.accountId))], from });
  for (const l of loaded) {
    const mine = received.filter((p) => p.accountId === l.row.accountId && p.effectiveOn >= l.row.startsOn).map((p) => ({ on: p.effectiveOn, amount: p.amount }));
    out.set(l.row.id, standingOf(terms(l), mine, today, graceDays));
  }
  return out;
}

function present(l: Loaded, standing: Standing) {
  const status = statusOf([...l.events].reverse());
  let cumulative = 0n;
  return {
    id: l.row.id,
    accountId: l.row.accountId,
    kind: l.row.kind,
    total: l.row.total,
    currency: l.row.currency,
    startsOn: l.row.startsOn,
    note: l.row.note,
    createdByUserId: l.row.createdByUserId,
    createdAt: l.row.createdAt,
    status,
    goodStanding: goodStanding(status, standing),
    paid: standing.paid,
    missedInstallmentNo: standing.missedNo,
    nextDue: standing.nextDue,
    installments: l.installments.map((i) => {
      cumulative += i.amount;
      return { no: i.no, dueOn: i.dueOn, amount: i.amount, covered: standing.paid >= cumulative };
    }),
    history: l.events.map((e) => ({ id: e.id, seq: e.seq, kind: e.kind, installmentNo: e.installmentNo, note: e.note, actorUserId: e.actorUserId, source: e.source, detail: e.detail, createdAt: e.createdAt })),
  };
}

const NO_TERMINAL = sql`not exists (select 1 from collections.commitment_event t where t.organization_id = ${commitment.organizationId} and t.commitment_id = ${commitment.id} and t.kind <> 'created')`;

export async function createCommitment(env: UserActionEnv, input: z.infer<typeof commitmentCreateInput>) {
  const { tx } = env;
  const [existing] = await tx.select().from(commitment).where(eq(commitment.id, input.id));
  if (existing) {
    if (existing.accountId !== input.accountId || existing.total !== input.total || existing.kind !== input.kind) throw new TRPCError({ code: "CONFLICT", message: "That id was used for another commitment" });
    return getCommitment(tx, existing.id);
  }
  const config = (await readSetting(tx, commitmentsSetting)).value;
  const kind = config.kinds.find((k) => k.key === input.kind);
  if (!kind) throw bad(`Unknown commitment kind ${input.kind}`);
  const today = await todayOf(tx);
  const startsOn = input.startsOn ?? today;
  const problems = scheduleProblems(kind, input.total, startsOn, input.installments);
  if (problems.length) throw bad(problems.join(". "));
  if (!(await accountStatusOf(tx, input.accountId))) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
  const [open] = await tx.select({ id: commitment.id }).from(commitment).where(and(eq(commitment.accountId, input.accountId), NO_TERMINAL)).limit(1);
  if (open) throw new TRPCError({ code: "CONFLICT", message: "The account already has an active commitment; cancel it before making another" });
  const { currency } = await accountBalance(tx, input.accountId);

  let row: CommitmentRow;
  try {
    [row] = (await tx.transaction((sp) =>
      sp.insert(commitment).values({ id: input.id, organizationId: env.organizationId, accountId: input.accountId, kind: input.kind, total: input.total, currency, startsOn, note: input.note ?? null, createdByUserId: env.actor.userId, source: env.source }).returning(),
    )) as [CommitmentRow];
  } catch (error) {
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: "That commitment already exists" });
    throw error;
  }
  await tx.insert(commitmentInstallment).values(input.installments.map((i, n) => ({ organizationId: env.organizationId, commitmentId: row.id, no: n + 1, dueOn: i.dueOn, amount: i.amount })));
  await tx.insert(commitmentEvent).values({ organizationId: env.organizationId, commitmentId: row.id, kind: "created", note: input.note ?? null, actorUserId: env.actor.userId, source: env.source });
  await env.audit({ action: "collections.commitment_create", subjectType: "commitment", subjectId: row.id, after: { accountId: row.accountId, kind: row.kind, total: row.total.toString(), installments: input.installments.length, startsOn } });
  await env.publish(commitmentCreated, { commitmentId: row.id, accountId: row.accountId, kind: row.kind, total: row.total.toString(), installments: input.installments.length });
  return getCommitment(tx, row.id);
}

export async function getCommitment(tx: Transaction, id: string) {
  const [row] = await tx.select().from(commitment).where(eq(commitment.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Commitment not found" });
  const [loaded] = await loadMany(tx, [row]);
  const config = (await readSetting(tx, commitmentsSetting)).value;
  const standing = (await standings(tx, [loaded!], await todayOf(tx), config.graceDays)).get(id)!;
  return present(loaded!, standing);
}

export async function listCommitments(tx: Transaction, f: z.infer<typeof commitmentFilter>) {
  const rows = await tx
    .select()
    .from(commitment)
    .where(f.accountId ? eq(commitment.accountId, f.accountId) : undefined)
    .orderBy(desc(commitment.createdAt), desc(commitment.id));
  const loaded = await loadMany(tx, rows);
  const config = (await readSetting(tx, commitmentsSetting)).value;
  const map = await standings(tx, loaded, await todayOf(tx), config.graceDays);
  return loaded
    .map((l) => present(l, map.get(l.row.id)!))
    .filter((c) => (f.status ? c.status === f.status : true) && (f.inGoodStanding === undefined ? true : c.goodStanding === f.inGoodStanding))
    .slice(f.offset, f.offset + f.limit);
}

/** Staff withdraw a commitment (the customer retracted, or it was entered by mistake). */
export async function cancelCommitment(env: UserActionEnv, input: { id: string; note: string }) {
  const { tx } = env;
  const [row] = await tx.select().from(commitment).where(eq(commitment.id, input.id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Commitment not found" });
  const [loaded] = await loadMany(tx, [row]);
  const status = statusOf([...loaded!.events].reverse());
  if (status === "cancelled") return getCommitment(tx, row.id);
  if (status !== "active") throw new TRPCError({ code: "PRECONDITION_FAILED", message: `The commitment is already ${status}` });
  try {
    await tx.transaction((sp) => sp.insert(commitmentEvent).values({ organizationId: env.organizationId, commitmentId: row.id, kind: "cancelled", note: tidy(input.note), actorUserId: env.actor.userId, source: env.source }));
  } catch (error) {
    // The terminal event is unique: a default or completion that raced us won.
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: "The commitment just changed; look again" });
    throw error;
  }
  await env.audit({ action: "collections.commitment_cancel", subjectType: "commitment", subjectId: row.id, before: { status }, after: { status: "cancelled", note: input.note } });
  await env.publish(commitmentClosed, { commitmentId: row.id, accountId: row.accountId, status: "cancelled" });
  return getCommitment(tx, row.id);
}

export interface CommitmentCheck {
  checked: number;
  defaulted: number;
  completed: number;
}

/**
 * The daily check (D-02): every active commitment with an installment unpaid past its grace becomes defaulted
 * (an event naming the first one missed, once), and one that is paid in full becomes completed. Safe to run
 * again: the terminal event is unique.
 */
export async function checkCommitments(env: ActionEnv, today: string): Promise<CommitmentCheck> {
  const { tx } = env;
  const rows = await tx.select().from(commitment).where(NO_TERMINAL);
  const loaded = await loadMany(tx, rows);
  const config = (await readSetting(tx, commitmentsSetting)).value;
  const map = await standings(tx, loaded, today, config.graceDays);
  const result: CommitmentCheck = { checked: loaded.length, defaulted: 0, completed: 0 };
  for (const l of loaded) {
    const standing = map.get(l.row.id)!;
    const kind = standing.met ? ("completed" as const) : standing.missedNo !== null ? ("defaulted" as const) : null;
    if (!kind) continue;
    try {
      await tx.transaction((sp) =>
        sp.insert(commitmentEvent).values({
          organizationId: env.organizationId,
          commitmentId: l.row.id,
          kind,
          installmentNo: kind === "defaulted" ? standing.missedNo : null,
          actorUserId: env.actor.userId,
          source: env.source,
          detail: { asOf: today, paid: standing.paid.toString(), total: standing.total.toString() },
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    if (kind === "defaulted") {
      result.defaulted += 1;
      await env.audit({ action: "collections.commitment_default", subjectType: "commitment", subjectId: l.row.id, after: { installmentNo: standing.missedNo, paid: standing.paid.toString(), total: standing.total.toString() } });
      await env.publish(commitmentDefaulted, { commitmentId: l.row.id, accountId: l.row.accountId, installmentNo: standing.missedNo!, paid: standing.paid.toString(), total: standing.total.toString() });
    } else {
      result.completed += 1;
      await env.audit({ action: "collections.commitment_complete", subjectType: "commitment", subjectId: l.row.id, after: { paid: standing.paid.toString(), total: standing.total.toString() } });
      await env.publish(commitmentClosed, { commitmentId: l.row.id, accountId: l.row.accountId, status: "completed" });
    }
  }
  return result;
}

/** Active commitments of these accounts that are in good standing today (the disconnection exclusion). */
export async function goodStandingByAccount(tx: Transaction, accountIds: readonly string[], today: string): Promise<Map<string, { commitmentId: string; kind: string; nextDue: InstallmentTerm | null }>> {
  const out = new Map<string, { commitmentId: string; kind: string; nextDue: InstallmentTerm | null }>();
  if (accountIds.length === 0) return out;
  const rows = await tx.select().from(commitment).where(and(inArray(commitment.accountId, [...accountIds]), NO_TERMINAL));
  const loaded = await loadMany(tx, rows);
  const config = (await readSetting(tx, commitmentsSetting)).value;
  const map = await standings(tx, loaded, today, config.graceDays);
  for (const l of loaded) {
    const standing = map.get(l.row.id)!;
    if (goodStanding("active", standing)) out.set(l.row.accountId, { commitmentId: l.row.id, kind: l.row.kind, nextDue: standing.nextDue });
  }
  return out;
}

export type { CommitmentStatus };
