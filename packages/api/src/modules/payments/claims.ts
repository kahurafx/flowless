import type { Transaction } from "@flowless/db";
import { paymentClaim, paymentClaimResolution, paymentEvent, type CLAIM_OUTCOMES } from "@flowless/db/schema/payments";
import type { PaymentState } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv, UserActionEnv } from "../../kernel/action-env";
import { accountByNumber, accountRefsById, visibleAccountIds, type Viewer } from "../accounts";
import { normalizeReference } from "./aliases";
import { assignToAccount } from "./suspense";
import { latestTransition, lockPayment, type EventRow } from "./store";

/*
 * Claim by transaction code (P-07), the portal backstop. Someone says "provider code X is my
 * payment for account Y": a customer through the portal later, or staff on the phone with one.
 * `claimPayment` is the published use case. A claim is only ever a claim:
 *  - if the payment exists, is unmatched, and the account number the provider itself supplied
 *    is the claimed account (the account was created after the payment, say), the payment is
 *    applied: the provider's word, not the claimer's, decides;
 *  - if it is already on that account the claim is closed as confirmed;
 *  - otherwise the claim waits for staff (`claims.confirm` / `claims.reject`), and a claim for
 *    a code that has not arrived is a pending claim, settled when the payment arrives
 *    (`resolveClaimsOnArrival`, called by `ingestPayment`).
 * The answer to a claimer never says whether the code exists. A claim is insert-only; it is
 * open until a `payment_claim_resolution` row exists.
 */

export type ClaimStatus = "open" | (typeof CLAIM_OUTCOMES)[number];

export const claimInputSchema = z.object({
  transactionCode: z.string().trim().min(3).max(200),
  accountNumber: z.string().trim().min(1).max(100),
  note: z.string().trim().max(500).default(""),
});
export type ClaimInput = z.input<typeof claimInputSchema>;

export interface ClaimResult {
  claimId: string;
  /** `applied`: the payment is on the account now (or already was). `pending_review`: staff will look at it. */
  status: "applied" | "pending_review";
  replayed: boolean;
}

const codeOf = (value: string) => normalizeReference(value).toUpperCase();
const lockClaims = (tx: Transaction, code: string) => lockPayment(tx, `claim:${code}`);

/** Payments recorded under a code (any channel), original only, matched case-insensitively. */
async function paymentsByCode(tx: Transaction, code: string): Promise<EventRow[]> {
  return tx
    .select()
    .from(paymentEvent)
    .where(and(sql`upper(${paymentEvent.providerReference}) = ${code}`, isNull(paymentEvent.duplicateOfEventId)))
    .orderBy(paymentEvent.recordedAt);
}

async function resolve(env: ActionEnv, claimId: string, outcome: (typeof CLAIM_OUTCOMES)[number], reason: string, paymentEventId: string | null) {
  await env.tx
    .insert(paymentClaimResolution)
    .values({ organizationId: env.organizationId, claimId, outcome, reason, paymentEventId, decidedByUserId: env.actor.userId })
    .onConflictDoNothing();
  await env.audit({ action: `payments.claim_${outcome}`, subjectType: "payment_claim", subjectId: claimId, after: { outcome, paymentEventId }, reason });
}

async function openClaimsForCode(tx: Transaction, code: string) {
  return tx
    .select({ claim: paymentClaim })
    .from(paymentClaim)
    .leftJoin(paymentClaimResolution, and(eq(paymentClaimResolution.organizationId, paymentClaim.organizationId), eq(paymentClaimResolution.claimId, paymentClaim.id)))
    .where(and(eq(paymentClaim.transactionCode, code), isNull(paymentClaimResolution.id)))
    .orderBy(paymentClaim.createdAt)
    .then((rows) => rows.map((r) => r.claim));
}

export async function claimPayment(env: ActionEnv, rawInput: ClaimInput): Promise<ClaimResult> {
  const input = claimInputSchema.parse(rawInput);
  const { tx, organizationId } = env;
  const code = codeOf(input.transactionCode);
  const accountNumber = input.accountNumber.trim().toUpperCase();
  await lockClaims(tx, code);

  // The same person claiming the same code for the same account again gets the first claim back (a portal customer has no user: the note names the identity).
  const same = (await openClaimsForCode(tx, code)).find((c) => c.accountNumber === accountNumber && c.claimedByUserId === env.actor.userId && (env.actor.userId !== null || c.note === input.note));
  if (same) return { claimId: same.id, status: "pending_review", replayed: true };

  const account = await accountByNumber(tx, accountNumber);
  const [claim] = await tx
    .insert(paymentClaim)
    .values({ organizationId, transactionCode: code, accountNumber, accountId: account?.accountId ?? null, claimedByUserId: env.actor.userId, source: env.source, note: input.note })
    .returning();
  await env.audit({ action: "payments.claim_recorded", subjectType: "payment_claim", subjectId: claim!.id, after: { transactionCode: code, accountNumber, accountId: account?.accountId ?? null } });

  const [payment] = account ? await paymentsByCode(tx, code) : [];
  if (payment && account) {
    await lockPayment(tx, payment.id);
    const last = await latestTransition(tx, payment.id);
    const providerAccount = payment.accountReference ? await accountByNumber(tx, payment.accountReference) : null;
    if (providerAccount?.accountId === account.accountId) {
      if (last?.toState === "unmatched") {
        await assignToAccount(env, payment, account.accountId, account.number, "The provider's account number matches the claim", { resolution: "claim_matches_provider", claimId: claim!.id });
        await resolve(env, claim!.id, "confirmed", "The account number the provider supplied matches the claim", payment.id);
        return { claimId: claim!.id, status: "applied", replayed: false };
      }
      if (last?.accountId === account.accountId && last.toState !== "reversed") {
        await resolve(env, claim!.id, "confirmed", "The payment is already on that account", payment.id);
        return { claimId: claim!.id, status: "applied", replayed: false };
      }
    }
  }
  return { claimId: claim!.id, status: "pending_review", replayed: false };
}

/**
 * A payment just arrived (`ingestPayment`): claims waiting for its code are settled when the
 * provider's own matching agrees with them or contradicts them; an unmatched payment keeps its
 * open claims for staff. Claims never move a payment from here.
 */
export async function resolveClaimsOnArrival(env: ActionEnv, event: EventRow, matchedAccountId: string | null): Promise<void> {
  const open = await openClaimsForCode(env.tx, codeOf(event.providerReference));
  if (open.length === 0 || !matchedAccountId) return;
  for (const claim of open) {
    const claimed = claim.accountId ?? (await accountByNumber(env.tx, claim.accountNumber))?.accountId;
    if (claimed === matchedAccountId) await resolve(env, claim.id, "confirmed", "The payment arrived with an account number matching the claim", event.id);
    else await resolve(env, claim.id, "superseded", "The payment arrived matched to another account by the provider's account number", event.id);
  }
}

export const decideClaimSchema = z.object({ claimId: z.uuid(), reason: z.string().trim().min(1, "Say why").max(500) });

async function openClaim(tx: Transaction, claimId: string) {
  const [claim] = await tx.select().from(paymentClaim).where(eq(paymentClaim.id, claimId));
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
  const [done] = await tx.select().from(paymentClaimResolution).where(eq(paymentClaimResolution.claimId, claimId));
  if (done) throw new TRPCError({ code: "CONFLICT", message: `This claim is already ${done.outcome}` });
  return claim;
}

/** Staff confirm a claim: the payment must have arrived; an unmatched one is applied to the claimed account. */
export async function confirmClaim(env: UserActionEnv, viewer: Viewer, input: z.infer<typeof decideClaimSchema>): Promise<{ claimId: string; paymentEventId: string; accountId: string }> {
  const { tx } = env;
  const claim = await openClaim(tx, input.claimId);
  await lockClaims(tx, claim.transactionCode);
  const [payment] = await paymentsByCode(tx, claim.transactionCode);
  if (!payment) throw new TRPCError({ code: "CONFLICT", message: "That payment has not arrived yet; the claim stays open until it does" });
  const account = claim.accountId ? { accountId: claim.accountId, number: claim.accountNumber } : await accountByNumber(tx, claim.accountNumber);
  if (!account) throw new TRPCError({ code: "CONFLICT", message: `No account has the number ${claim.accountNumber}; reject the claim` });
  if (viewer.scope.kind !== "all" && !(await visibleAccountIds(tx, viewer)).includes(account.accountId)) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
  await lockPayment(tx, payment.id);
  const last = await latestTransition(tx, payment.id);
  if (last?.toState === "unmatched") {
    await assignToAccount(env, payment, account.accountId, account.number, input.reason, { resolution: "claim_confirmed_by_staff", claimId: claim.id, resolvedByUserId: env.actor.userId });
  } else if (!(last?.accountId === account.accountId && last.toState !== "reversed")) {
    throw new TRPCError({ code: "CONFLICT", message: `The payment is ${last?.toState ?? "new"}${last?.accountId ? " on another account" : ""}; it can only be applied while it is unmatched` });
  }
  await resolve(env, claim.id, "confirmed", input.reason, payment.id);
  // Competing claims on the same code lose.
  for (const other of await openClaimsForCode(tx, claim.transactionCode)) {
    if (other.id !== claim.id) await resolve(env, other.id, "superseded", `Claim ${claim.id} was confirmed`, payment.id);
  }
  return { claimId: claim.id, paymentEventId: payment.id, accountId: account.accountId };
}

export async function rejectClaim(env: UserActionEnv, input: z.infer<typeof decideClaimSchema>): Promise<{ claimId: string }> {
  const claim = await openClaim(env.tx, input.claimId);
  await lockClaims(env.tx, claim.transactionCode);
  const [payment] = await paymentsByCode(env.tx, claim.transactionCode);
  await resolve(env, claim.id, "rejected", input.reason, payment?.id ?? null);
  return { claimId: claim.id };
}

export const listClaimsSchema = z.object({
  status: z.enum(["open", "resolved", "all"]).default("open"),
  limit: z.number().int().min(1).max(200).default(50),
});

export interface ClaimItem {
  id: string;
  transactionCode: string;
  accountNumber: string;
  accountId: string | null;
  customerName: string | null;
  claimedByUserId: string | null;
  note: string;
  claimedAt: Date;
  ageHours: number;
  status: ClaimStatus;
  resolutionReason: string | null;
  decidedAt: Date | null;
  /** The payment the code belongs to, once it has arrived. */
  payment: { id: string; state: PaymentState; amount: bigint; currency: string; accountNumber: string | null } | null;
}

/** Claims for staff, oldest open first. A limited viewer (K-03) sees only claims on accounts they can see. */
export async function listClaims(tx: Transaction, viewer: Viewer, rawInput: z.input<typeof listClaimsSchema>): Promise<ClaimItem[]> {
  const input = listClaimsSchema.parse(rawInput);
  const visible = viewer.scope.kind === "all" ? null : await visibleAccountIds(tx, viewer);
  const rows = await tx
    .select({ claim: paymentClaim, resolution: paymentClaimResolution })
    .from(paymentClaim)
    .leftJoin(paymentClaimResolution, and(eq(paymentClaimResolution.organizationId, paymentClaim.organizationId), eq(paymentClaimResolution.claimId, paymentClaim.id)))
    .where(
      and(
        input.status === "open" ? isNull(paymentClaimResolution.id) : input.status === "resolved" ? sql`${paymentClaimResolution.id} is not null` : undefined,
        visible ? (visible.length > 0 ? inArray(paymentClaim.accountId, visible) : sql`false`) : undefined,
      ),
    )
    .orderBy(input.status === "open" ? paymentClaim.createdAt : desc(paymentClaim.createdAt))
    .limit(input.limit);
  const refs = await accountRefsById(tx, rows.flatMap((r) => (r.claim.accountId ? [r.claim.accountId] : [])));
  const now = Date.now();
  const out: ClaimItem[] = [];
  for (const { claim, resolution } of rows) {
    const [event] = await paymentsByCode(tx, claim.transactionCode);
    const last = event ? await latestTransition(tx, event.id) : undefined;
    const paymentRef = last?.accountId ? (await accountRefsById(tx, [last.accountId])).get(last.accountId) : undefined;
    out.push({
      id: claim.id,
      transactionCode: claim.transactionCode,
      accountNumber: claim.accountNumber,
      accountId: claim.accountId,
      customerName: claim.accountId ? (refs.get(claim.accountId)?.customerName ?? null) : null,
      claimedByUserId: claim.claimedByUserId,
      note: claim.note,
      claimedAt: claim.createdAt,
      ageHours: Math.floor((now - claim.createdAt.getTime()) / 3_600_000),
      status: resolution?.outcome ?? "open",
      resolutionReason: resolution?.reason ?? null,
      decidedAt: resolution?.decidedAt ?? null,
      payment: event && last ? { id: event.id, state: last.toState, amount: event.amount, currency: event.currency, accountNumber: paymentRef?.number ?? null } : null,
    });
  }
  return out;
}

/** How many open claims wait on each of these provider references (for the queue's flag). Keyed by the reference as stored. */
export async function openClaimCounts(tx: Transaction, references: readonly string[]): Promise<Map<string, number>> {
  if (references.length === 0) return new Map();
  const codes = [...new Set(references.map(codeOf))];
  const rows = await tx
    .select({ code: paymentClaim.transactionCode, n: sql<number>`count(*)::int` })
    .from(paymentClaim)
    .leftJoin(paymentClaimResolution, and(eq(paymentClaimResolution.organizationId, paymentClaim.organizationId), eq(paymentClaimResolution.claimId, paymentClaim.id)))
    .where(and(inArray(paymentClaim.transactionCode, codes), isNull(paymentClaimResolution.id)))
    .groupBy(paymentClaim.transactionCode);
  const byCode = new Map(rows.map((r) => [r.code, r.n]));
  return new Map(references.map((r) => [r, byCode.get(codeOf(r)) ?? 0]));
}

export interface PendingClaim {
  claimId: string;
  transactionCode: string;
  claimedAt: Date;
  /** Whether the claimed payment has arrived (it may then be waiting for staff). */
  paymentArrived: boolean;
}

/**
 * Published read for Collections (D-02, pending payment claim): the open claims on each of these
 * accounts, so a promise or a disconnection can wait for a customer who says they have paid.
 * Accounts with no open claim are absent from the map. Claims for a number that did not resolve
 * to an account are not included.
 */
export async function pendingClaimsByAccount(tx: Transaction, accountIds: readonly string[]): Promise<Map<string, PendingClaim[]>> {
  const out = new Map<string, PendingClaim[]>();
  if (accountIds.length === 0) return out;
  const rows = await tx
    .select({ claim: paymentClaim })
    .from(paymentClaim)
    .leftJoin(paymentClaimResolution, and(eq(paymentClaimResolution.organizationId, paymentClaim.organizationId), eq(paymentClaimResolution.claimId, paymentClaim.id)))
    .where(and(inArray(paymentClaim.accountId, [...accountIds]), isNull(paymentClaimResolution.id)))
    .orderBy(paymentClaim.createdAt);
  for (const { claim } of rows) {
    const arrived = (await paymentsByCode(tx, claim.transactionCode)).length > 0;
    const list = out.get(claim.accountId!) ?? [];
    list.push({ claimId: claim.id, transactionCode: claim.transactionCode, claimedAt: claim.createdAt, paymentArrived: arrived });
    out.set(claim.accountId!, list);
  }
  return out;
}
