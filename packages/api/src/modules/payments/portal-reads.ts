import type { Transaction } from "@flowless/db";
import { paymentEvent, paymentReceipt, paymentTransition } from "@flowless/db/schema/payments";
import type { PaymentChannel, PaymentState } from "@flowless/shared-types";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";
import type { HeldPeriod } from "../accounts";
import { todayIn } from "@flowless/shared-types";
import { organizationTimeZone } from "../../kernel/regional";

/*
 * Payments' published reads for the customer portal (U-04, P-01, P-10) and the setting for paying from it.
 * Every read takes the viewer's account scopes (account id, number, the periods their customers held it)
 * and returns nothing outside them. Only states a customer should see are shown, with plain labels:
 * unmatched (suspense) and duplicate payments are internal and never listed. Staff-only fields (payload,
 * transitions, payer name and phone, who recorded it) are not returned.
 */

export interface PortalPaymentScope {
  accountId: string;
  number: string;
  periods: readonly HeldPeriod[];
}

export const PORTAL_PAYMENT_STATUSES = ["in_progress", "received", "failed", "reversed"] as const;
export type PortalPaymentStatus = (typeof PORTAL_PAYMENT_STATUSES)[number];

const STATUS_OF: Partial<Record<PaymentState, PortalPaymentStatus>> = {
  initiated: "in_progress",
  pending: "in_progress",
  received: "received",
  matched: "received",
  allocated: "received",
  reconciled: "received",
  failed: "failed",
  reversed: "reversed",
};
export const PORTAL_PAYMENT_LABELS: Record<PortalPaymentStatus, string> = {
  in_progress: "Waiting for your approval on the phone",
  received: "Received",
  failed: "Did not complete",
  reversed: "Reversed",
};
const CHANNEL_LABELS: Record<PaymentChannel, string> = {
  mpesa_c2b: "M-Pesa",
  mpesa_stk: "M-Pesa",
  bank: "Bank",
  card: "Card",
  cash: "Cash",
  cheque: "Cheque",
  bulk: "Bulk payment",
};

export interface PortalPayment {
  id: string;
  accountId: string;
  accountNumber: string;
  date: Date;
  channel: string;
  amount: bigint;
  currency: string;
  /** The payer's own reference (the M-Pesa code, the bank reference). */
  reference: string;
  receiptNumber: string | null;
  status: PortalPaymentStatus;
  statusLabel: string;
}

const NOTHING = "00000000-0000-0000-0000-000000000000";

async function scoped(tx: Transaction, scopes: readonly PortalPaymentScope[], options: { eventId?: string; accountId?: string; limit: number; offset: number }): Promise<PortalPayment[]> {
  const mine = scopes.filter((s) => (!options.accountId || s.accountId === options.accountId) && s.periods.length > 0);
  if (mine.length === 0) return [];
  const byId = new Map(mine.map((s) => [s.accountId, s]));
  const byNumber = new Map(mine.map((s) => [s.number.toUpperCase(), s]));
  // Matched to one of the viewer's accounts, or a push they started that is not matched yet (it names the account number only).
  const current = and(
    eq(paymentTransition.organizationId, paymentEvent.organizationId),
    eq(paymentTransition.paymentEventId, paymentEvent.id),
    sql`${paymentTransition.step} = (select max(m.step) from payments.payment_transition m where m.organization_id = ${paymentEvent.organizationId} and m.payment_event_id = ${paymentEvent.id})`,
  );
  const rows = await tx
    .select({ event: paymentEvent, state: paymentTransition.toState, accountId: paymentTransition.accountId, receipt: paymentReceipt.number })
    .from(paymentEvent)
    .innerJoin(paymentTransition, current)
    .leftJoin(paymentReceipt, and(eq(paymentReceipt.organizationId, paymentEvent.organizationId), eq(paymentReceipt.paymentEventId, paymentEvent.id)))
    .where(
      and(
        options.eventId ? eq(paymentEvent.id, options.eventId) : undefined,
        sql`${paymentEvent.duplicateOfEventId} is null`,
        sql`(${inArray(paymentTransition.accountId, [...byId.keys()].length ? [...byId.keys()] : [NOTHING])}
          or (${paymentEvent.channel} = 'mpesa_stk' and ${paymentTransition.toState} in ('initiated', 'pending', 'failed') and ${paymentTransition.accountId} is null
              and upper(${paymentEvent.accountReference}) in (${sql.join([...byNumber.keys()].map((n) => sql`${n}`), sql`, `)})))`,
      ),
    )
    .orderBy(desc(paymentEvent.occurredAt), desc(paymentEvent.id))
    .limit(options.eventId ? 1 : 1000);
  const timeZone = await organizationTimeZone(tx);
  const out: PortalPayment[] = [];
  for (const r of rows) {
    const status = STATUS_OF[r.state];
    const scope = r.accountId ? byId.get(r.accountId) : r.event.accountReference ? byNumber.get(r.event.accountReference.toUpperCase()) : undefined;
    if (!status || !scope) continue;
    // Holder periods are organization dates, so the payment's date is too (NF-33).
    const day = todayIn(timeZone, r.event.occurredAt);
    if (!scope.periods.some((p) => day >= p.validFrom && (p.validTo === null || day < p.validTo))) continue;
    out.push({
      id: r.event.id,
      accountId: scope.accountId,
      accountNumber: scope.number,
      date: r.event.occurredAt,
      channel: CHANNEL_LABELS[r.event.channel],
      amount: r.event.amount,
      currency: r.event.currency,
      reference: r.event.providerReference,
      receiptNumber: r.receipt ?? null,
      status,
      statusLabel: PORTAL_PAYMENT_LABELS[status],
    });
  }
  return out.slice(options.offset, options.offset + options.limit);
}

/** The viewer's payments, newest first. */
export const customerPayments = (tx: Transaction, scopes: readonly PortalPaymentScope[], options: { accountId?: string; limit: number; offset: number }) => scoped(tx, scopes, options);

export interface PortalPaymentDetail extends PortalPayment {
  receipt: { number: string; issuedAt: Date } | null;
}

/** One payment of the viewer's, with its receipt data, or null. */
export async function customerPayment(tx: Transaction, scopes: readonly PortalPaymentScope[], paymentId: string): Promise<PortalPaymentDetail | null> {
  const [p] = await scoped(tx, scopes, { eventId: paymentId, limit: 1, offset: 0 });
  if (!p) return null;
  const [receipt] = await tx.select({ number: paymentReceipt.number, issuedAt: paymentReceipt.issuedAt }).from(paymentReceipt).where(eq(paymentReceipt.paymentEventId, paymentId));
  return { ...p, receipt: receipt ?? null };
}

/** The status of a push the viewer started (an unmatched or pending payment is found by its account number). */
export const customerPaymentStatus = customerPayment;

/** Limits for paying from the portal (P-01): minor-unit amounts and how many pushes an hour. */
export const portalPaySchema = z.object({
  /** Smallest and largest amount of one push, in minor units. */
  minAmount: z.number().int().min(1).max(1_000_000_000).default(1_000),
  maxAmount: z.number().int().min(1).max(10_000_000_000).default(15_000_000),
  perIdentityPerHour: z.number().int().min(1).max(1000).default(5),
  perAccountPerHour: z.number().int().min(1).max(1000).default(10),
});
export type PortalPaySetting = z.infer<typeof portalPaySchema>;

export const portalPaySetting = defineSetting<PortalPaySetting>({
  key: "payments.portal_pay",
  module: "payments",
  label: "Paying from the customer portal",
  description: "Smallest and largest amount of one M-Pesa push from the portal (minor units) and how many a customer or an account may start in an hour.",
  schema: portalPaySchema,
  default: portalPaySchema.parse({}),
});
