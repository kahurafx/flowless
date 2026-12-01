import type { Transaction } from "@flowless/db";
import { paymentRequest } from "@flowless/db/schema/portal";
import type { ModuleKey } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import type { SettingDef } from "../../kernel/config-store";
import type { AuditNote } from "../../trpc";
import { portalAccounts, portalCustomers, type HeldPeriod } from "../accounts";
import { customerAccountPosition, customerInvoice, customerInvoices, customerStatement } from "../billing";
import { claimPayment, customerPayment, customerPayments, customerPaymentStatus, initiateStkPush, portalPaySetting, type PortalPayment } from "../payments";
import { normalizePhone } from "./otp";
import { countSince, record } from "./rate";
import { securitySetting } from "./settings";
import { brandingOf } from "./staff";


/*
 * The customer side of bills, statements, payments, paying and claiming (U-04, P-01, P-07, P-10). Every
 * procedure starts from the viewer's accounts (`scopesOf`: the accounts their customers hold or held and
 * the periods they held them) and hands the owning module only those scopes, never an id the client
 * typed without checking it is in them. An id outside the scopes is NOT_FOUND, the same answer as an id
 * that does not exist. Money crosses the wire as bigint minor units.
 */

/** What these use cases need from the procedure context. */
export interface CustomerCtx {
  tx: Transaction;
  organizationId: string;
  entitlements(): Promise<ModuleKey[]>;
  customer: { identityId: string; phone: string; customerIds: readonly string[] };
  clientIp: string | null;
  audit(note: AuditNote): Promise<void>;
  publish: ActionEnv["publish"];
  notify(input: import("../../kernel/notification-store").Notify): Promise<unknown>;
  storage?: import("../../kernel/storage").Storage | undefined;
  config<T>(def: SettingDef<T>, at?: Date): Promise<T>;
}

export interface AccountScope {
  accountId: string;
  number: string;
  /** Whether one of the viewer's customers holds the account now. */
  current: boolean;
  periods: HeldPeriod[];
  customerIds: string[];
}

/** Billing and Payments are optional: a portal call that needs one answers NOT_FOUND, plainly, while the rest of the portal works. */
export async function need(ctx: CustomerCtx, module: ModuleKey, what: string): Promise<void> {
  if (!(await ctx.entitlements()).includes(module)) throw new TRPCError({ code: "NOT_FOUND", message: `${what} are not available here` });
}

export async function scopesOf(ctx: CustomerCtx): Promise<AccountScope[]> {
  const by = new Map<string, AccountScope>();
  for (const a of await portalAccounts(ctx.tx, ctx.customer.customerIds)) {
    const scope = by.get(a.accountId) ?? { accountId: a.accountId, number: a.number, current: false, periods: [], customerIds: [] };
    // The first holder also owns everything dated before their first period: no one held the account earlier.
    scope.periods.push(...a.periods.map((p, i) => (a.firstHolder && i === 0 ? { ...p, validFrom: "0001-01-01" } : p)));
    scope.customerIds.push(a.customerId);
    scope.current ||= a.current;
    by.set(a.accountId, scope);
  }
  for (const s of by.values()) s.periods.sort((x, y) => x.validFrom.localeCompare(y.validFrom));
  return [...by.values()];
}

export const notFound = (what: string) => new TRPCError({ code: "NOT_FOUND", message: `${what} was not found` });

export function inScope(scopes: readonly AccountScope[], accountId: string): AccountScope {
  const scope = scopes.find((s) => s.accountId === accountId);
  if (!scope) throw notFound("That account");
  return scope;
}

const toPaymentScopes = (scopes: readonly AccountScope[]) => scopes.map((s) => ({ accountId: s.accountId, number: s.number, periods: s.periods }));
const page = z.object({ accountId: z.uuid().optional(), limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(100_000).default(0) });

/* ---------- bills ---------- */

export async function listBills(ctx: CustomerCtx, input: z.infer<typeof page>) {
  await need(ctx, "billing", "Bills");
  const scopes = await scopesOf(ctx);
  if (input.accountId) inScope(scopes, input.accountId);
  return customerInvoices(ctx.tx, scopes, { ...(input.accountId ? { accountId: input.accountId } : {}), limit: input.limit, offset: input.offset });
}

export async function getBill(ctx: CustomerCtx, id: string) {
  await need(ctx, "billing", "Bills");
  const bill = await customerInvoice(ctx.tx, await scopesOf(ctx), id);
  if (!bill) throw notFound("That bill");
  return bill;
}

/** The bill as structured, printable data (the web app renders it as a page and a PDF). */
export async function printBill(ctx: CustomerCtx, id: string) {
  const bill = await getBill(ctx, id);
  const scopes = await scopesOf(ctx);
  const scope = inScope(scopes, bill.accountId);
  const customers = await portalCustomers(ctx.tx, scope.customerIds);
  const branding = await brandingOf(ctx.tx, "");
  return {
    from: { name: branding.displayName, phone: branding.supportPhone, email: branding.supportEmail, terms: branding.termsText },
    billedTo: { name: customers[0]?.name ?? null, accountNumber: scope.number },
    bill,
  };
}

export const statementInput = z
  .object({ accountId: z.uuid(), from: z.iso.date().optional(), to: z.iso.date().optional() })
  .refine((i) => !i.from || !i.to || i.from <= i.to, { message: "The start date must not be after the end date" });

export async function statementOf(ctx: CustomerCtx, input: z.infer<typeof statementInput>) {
  await need(ctx, "billing", "Statements");
  const scope = inScope(await scopesOf(ctx), input.accountId);
  const statement = await customerStatement(ctx.tx, scope, { ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}) });
  return { ...statement, accountNumber: scope.number };
}

export async function balances(ctx: CustomerCtx, accountId?: string) {
  await need(ctx, "billing", "Balances");
  const scopes = await scopesOf(ctx);
  if (accountId) inScope(scopes, accountId);
  const out = [];
  for (const scope of scopes) {
    if (accountId && scope.accountId !== accountId) continue;
    out.push({ accountNumber: scope.number, current: scope.current, ...(await customerAccountPosition(ctx.tx, scope)) });
  }
  return out;
}

/* ---------- payments ---------- */

export async function listPayments(ctx: CustomerCtx, input: z.infer<typeof page>) {
  await need(ctx, "payments", "Payments");
  const scopes = await scopesOf(ctx);
  if (input.accountId) inScope(scopes, input.accountId);
  return customerPayments(ctx.tx, toPaymentScopes(scopes), { ...(input.accountId ? { accountId: input.accountId } : {}), limit: input.limit, offset: input.offset });
}

export async function getPayment(ctx: CustomerCtx, id: string) {
  await need(ctx, "payments", "Payments");
  const payment = await customerPayment(ctx.tx, toPaymentScopes(await scopesOf(ctx)), id);
  if (!payment) throw notFound("That payment");
  return payment;
}

/* ---------- paying by M-Pesa (STK push) ---------- */

export const payInput = z.object({
  accountId: z.uuid(),
  /** Minor units. */
  amount: z.bigint().positive(),
  /** Defaults to the signed-in phone. */
  phone: z.string().trim().min(3).max(32).optional(),
  /** Minted by the device for this payment attempt; repeating it returns the first push. */
  idempotencyKey: z.string().trim().min(8).max(100),
});

const HOUR = 60 * 60 * 1000;
export const customerEnv = (ctx: CustomerCtx): ActionEnv => ({ tx: ctx.tx, organizationId: ctx.organizationId, actor: { userId: null }, source: "api", audit: (note) => ctx.audit(note), publish: (event, payload) => ctx.publish(event, payload) });

export interface PayStarted {
  requestId: string;
  replayed: boolean;
  payment: PortalPayment;
}

export async function startPayment(ctx: CustomerCtx, input: z.infer<typeof payInput>): Promise<PayStarted> {
  await need(ctx, "payments", "Payments");
  const scope = inScope(await scopesOf(ctx), input.accountId);
  if (!scope.current) throw notFound("That account");
  const { identityId } = ctx.customer;
  const paymentScopes = toPaymentScopes([scope]);

  // The same key from the same customer is the same payment: take turns, then return the first.
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`portal.pay:${ctx.organizationId}:${identityId}:${input.idempotencyKey}`}, 0))`);
  const [existing] = await ctx.tx.select().from(paymentRequest).where(and(eq(paymentRequest.identityId, identityId), eq(paymentRequest.idempotencyKey, input.idempotencyKey)));
  if (existing) {
    if (existing.accountId !== input.accountId || existing.amount !== input.amount) throw new TRPCError({ code: "CONFLICT", message: "That request was already used for a different payment. Start a new payment." });
    const payment = await customerPayment(ctx.tx, paymentScopes, existing.paymentEventId);
    if (!payment) throw notFound("That payment");
    return { requestId: existing.id, replayed: true, payment };
  }

  const limits = await ctx.config(portalPaySetting);
  if (input.amount < BigInt(limits.minAmount) || input.amount > BigInt(limits.maxAmount)) throw new TRPCError({ code: "BAD_REQUEST", message: "That amount is outside what can be paid from the portal" });
  const phone = await normalizePhone(ctx, input.phone ?? ctx.customer.phone);
  const since = new Date(Date.now() - HOUR);
  const [byIdentity] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(paymentRequest).where(and(eq(paymentRequest.identityId, identityId), gt(paymentRequest.createdAt, since)));
  const [byAccount] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(paymentRequest).where(and(eq(paymentRequest.accountId, input.accountId), gt(paymentRequest.createdAt, since)));
  if ((byIdentity?.n ?? 0) >= limits.perIdentityPerHour || (byAccount?.n ?? 0) >= limits.perAccountPerHour) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many payment requests. Please wait a while before trying again." });

  let started;
  try {
    started = await initiateStkPush(customerEnv(ctx), { accountReference: scope.number, phone, amount: input.amount });
  } catch {
    // Provider and configuration detail stays in the server; the customer gets a plain answer and nothing is recorded.
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Paying from the portal is not available right now. Please try again shortly." });
  }
  const payment = await customerPayment(ctx.tx, paymentScopes, started.eventId);
  if (!payment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Paying from the portal is not available right now. Please try again shortly." });
  const [row] = await ctx.tx
    .insert(paymentRequest)
    .values({ organizationId: ctx.organizationId, identityId, accountId: input.accountId, idempotencyKey: input.idempotencyKey, amount: input.amount, currency: payment.currency, paymentEventId: started.eventId })
    .returning();
  await ctx.audit({ action: "portal.pay_initiated", subjectType: "payment", subjectId: started.eventId, after: { requestId: row!.id, accountId: input.accountId, amount: input.amount.toString(), currency: payment.currency } });
  return { requestId: row!.id, replayed: false, payment };
}

/** The state of a push this customer started (never anyone else's). */
export async function paymentStatus(ctx: CustomerCtx, requestId: string) {
  await need(ctx, "payments", "Payments");
  const [request] = await ctx.tx.select().from(paymentRequest).where(and(eq(paymentRequest.id, requestId), eq(paymentRequest.identityId, ctx.customer.identityId)));
  if (!request) throw notFound("That payment request");
  const payment = await customerPaymentStatus(ctx.tx, toPaymentScopes(await scopesOf(ctx)), request.paymentEventId);
  if (!payment) throw notFound("That payment request");
  return { requestId, payment };
}

/* ---------- claiming a payment by transaction code ---------- */

export const claimInput = z.object({ transactionCode: z.string().trim().min(3).max(200), accountNumber: z.string().trim().min(1).max(100) });

export const CLAIM_OUTCOMES = ["matched", "pending_review", "not_found"] as const;
const CLAIM_TEXT: Record<(typeof CLAIM_OUTCOMES)[number], string> = {
  matched: "Your payment has been applied to your account.",
  pending_review: "We have your claim. The utility will check it and apply the payment if it is yours.",
  not_found: "That is not one of your accounts. Check the account number and try again.",
};

/**
 * A customer says "this transaction code was my payment for my account". Payments decides (the provider's own account
 * number, never the claimer's word); the answer is the same whether or not the code exists, so codes cannot be probed.
 * Every attempt counts against hourly limits per customer and per address, found or not.
 */
export async function submitClaim(ctx: CustomerCtx, input: z.infer<typeof claimInput>) {
  await need(ctx, "payments", "Payments");
  const limits = (await ctx.config(securitySetting)).limits;
  const idKey = `claim:${ctx.customer.identityId}`;
  const ipKey = ctx.clientIp ? `claimip:${ctx.clientIp}` : null;
  if ((await countSince(ctx.tx, "claim_request", idKey)) >= limits.claimsPerIdentity || (ipKey && (await countSince(ctx.tx, "claim_request", ipKey)) >= limits.claimsPerAddress)) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many attempts. Try again later." });
  }
  await record(ctx.tx, ctx.organizationId, "claim_request", idKey);
  if (ipKey) await record(ctx.tx, ctx.organizationId, "claim_request", ipKey);

  const wanted = input.accountNumber.trim().toUpperCase();
  const scope = (await scopesOf(ctx)).find((s) => s.current && s.number.toUpperCase() === wanted);
  if (!scope) return { outcome: "not_found" as const, message: CLAIM_TEXT.not_found };
  const result = await claimPayment(customerEnv(ctx), { transactionCode: input.transactionCode, accountNumber: scope.number, note: `Claimed in the customer portal (identity ${ctx.customer.identityId})` });
  const outcome = result.status === "applied" ? ("matched" as const) : ("pending_review" as const);
  await ctx.audit({ action: "portal.claim_submitted", subjectType: "payment_claim", subjectId: result.claimId, after: { accountId: scope.accountId, outcome, replayed: result.replayed } });
  return { outcome, message: CLAIM_TEXT[outcome] };
}

export const pageInput = page.prefault({});
