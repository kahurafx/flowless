import { withTenant } from "@flowless/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, collapsePairs, todayIn } from "@flowless/shared-types";
import { postPayment, reversePayment } from "..";
import { expectCode, setupBillingEnv, type BillingEnv } from "./test-support";

/*
 * P6-1: Billing's published payment posting (P-04, B-17, NF-22) on a private database.
 */

let env: BillingEnv;
beforeAll(async () => {
  env = await setupBillingEnv();
});
afterAll(() => env?.t.stop());

/** Postings carry the organization's calendar date, which is not the UTC date for the first hours of its day. */
const TODAY = todayIn("Africa/Nairobi");
const BILL = 102_900n;

const pay = (accountId: string, amount: bigint, over: Record<string, unknown> = {}) => {
  const input = { accountId, amount, currency: "KES", paymentEventId: randomUUID(), receivedOn: TODAY, reference: "QWE123", ...over };
  return { input, run: () => withTenant(env.t.app, env.orgA, (tx) => postPayment(tx, env.orgA, input as never)) };
};
const reverse = (paymentEventId: string, reason = "Bounced") => withTenant(env.t.app, env.orgA, (tx) => reversePayment(tx, env.orgA, { paymentEventId, reason }));
const balance = async (accountId: string) => (await env.admin.billing.balance({ accountId })).balance;

/** An account with two invoices (Feb then Mar, 102,900 each), returning their ids oldest first. */
async function twoInvoices() {
  const accountId = env.newAccount();
  const first = await env.admin.billing.invoices.issueUsage(env.usage(accountId) as never);
  const second = await env.admin.billing.invoices.issueUsage(env.usage(accountId, { period: "2025-03", reading: { dial: 120 }, readings: [{ period: "2025-01", kind: "actual", dial: 100 }, { period: "2025-02", kind: "actual", dial: 110 }] }) as never);
  if (first.outcome !== "issued" || second.outcome !== "issued") throw new Error("setup bills were not issued");
  return { accountId, a: first.document.id, b: second.document.id };
}

const allocationRows = (eventId: string) =>
  env.rows<{ kind: string; document_id: string | null; amount: string; reverses_allocation_id: string | null }>(
    sql`select kind, document_id, amount::text, reverses_allocation_id from billing.payment_allocation where payment_event_id = ${eventId} order by created_at, id`,
  );

describe("postPayment (P-04)", () => {
  it("allocates oldest invoice first, leaves the rest open and moves the balance", async () => {
    const { accountId, a, b } = await twoInvoices();
    expect(await balance(accountId)).toBe(2n * BILL);
    const p = pay(accountId, 150_000n);
    const posted = await p.run();
    expect(posted.replayed).toBe(false);
    expect(posted.allocations.map((x) => [x.kind, x.documentId, x.amount])).toEqual([["invoice", a, BILL], ["invoice", b, 150_000n - BILL]]);
    expect(await balance(accountId)).toBe(2n * BILL - 150_000n);
    const [txn] = await env.rows<{ entry_type: string; entry_count: number; source_ref: string }>(sql`select entry_type, entry_count, source_ref from billing.ledger_transaction where id = ${posted.transactionId}`);
    expect(txn).toEqual({ entry_type: "payment", entry_count: 2, source_ref: p.input.paymentEventId });
  });

  it("is idempotent by the payment event id and refuses the same event with other details", async () => {
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 50_000n);
    const first = await p.run();
    const again = await p.run();
    expect(again).toMatchObject({ replayed: true, transactionId: first.transactionId });
    expect(again.allocations).toEqual(first.allocations);
    expect(await env.rows(sql`select 1 from billing.ledger_transaction where source_ref = ${p.input.paymentEventId}`)).toHaveLength(1);
    expect(await env.rows(sql`select 1 from billing.payment_allocation where payment_event_id = ${p.input.paymentEventId}`)).toHaveLength(first.allocations.length);
    expect(await balance(accountId)).toBe(2n * BILL - 50_000n);
    await expectCode(pay(accountId, 60_000n, { paymentEventId: p.input.paymentEventId }).run(), "CONFLICT");
  });

  it("goes to arrears after the invoices, then holds the rest as customer credit", async () => {
    const accountId = env.newAccount();
    await env.admin.billing.invoices.issueUsage(env.usage(accountId) as never);
    // A transferred-in balance no document explains.
    const id = randomUUID();
    await env.t.admin.execute(sql`with t as (
        insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, idempotency_key)
        values (${id}, ${env.orgA}, 'transfer', 'KES', 2, current_date, ${`xfer:${id}`}) returning id)
      insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      select ${env.orgA}, t.id, v.line_no, 'KES', v.side, 20000, v.ledger_account, ${accountId}::uuid
        from t, (values (0, 'debit', 'receivable'), (1, 'credit', 'transfer_clearing')) as v(line_no, side, ledger_account)`);
    const posted = await pay(accountId, BILL + 23_000n).run();
    expect(posted.allocations.map((x) => [x.kind, x.amount])).toEqual([["invoice", BILL], ["arrears", 20_000n], ["credit", 3_000n]]);
    expect(await balance(accountId)).toBe(-3_000n);
  });

  it("settles exactly the documents named and holds the remainder as credit", async () => {
    const { accountId, a, b } = await twoInvoices();
    const posted = await pay(accountId, 100_000n, { allocations: [{ documentId: b, amount: 60_000n }] }).run();
    expect(posted.allocations.map((x) => [x.kind, x.documentId, x.amount])).toEqual([["invoice", b, 60_000n], ["credit", null, 40_000n]]);
    // More than is open on a document, a stranger's document, or more than the payment: refused, nothing posted.
    await expectCode(pay(accountId, 500_000n, { allocations: [{ documentId: a, amount: BILL + 1n }] }).run(), "BAD_REQUEST");
    await expectCode(pay(accountId, 500_000n, { allocations: [{ documentId: randomUUID(), amount: 1n }] }).run(), "BAD_REQUEST");
    await expectCode(pay(accountId, 10n, { allocations: [{ documentId: a, amount: 11n }] }).run(), "BAD_REQUEST");
    expect(await balance(accountId)).toBe(2n * BILL - 100_000n);
  });

  it("refuses a non-positive amount and another currency", async () => {
    const accountId = env.newAccount();
    await expectCode(pay(accountId, 0n).run(), "BAD_REQUEST");
    await expectCode(pay(accountId, -5n).run(), "BAD_REQUEST");
    await expectCode(pay(accountId, 5n, { currency: "USD" }).run(), "BAD_REQUEST", /currency/);
  });

  it("follows the allocation order setting", async () => {
    const { accountId, b } = await twoInvoices();
    const current = (await env.admin.config.list()).find((s) => s.key === "billing.payments")!;
    await env.admin.config.set({ key: "billing.payments", value: { allocationOrder: "newest_first" }, expectedVersion: current.version });
    const posted = await pay(accountId, 10_000n).run();
    expect(posted.allocations.map((x) => [x.documentId, x.amount])).toEqual([[b, 10_000n]]);
    const set = (await env.admin.config.list()).find((s) => s.key === "billing.payments")!;
    await env.admin.config.set({ key: "billing.payments", value: { allocationOrder: "oldest_first" }, expectedVersion: set.version });
  });
});

describe("reversePayment (NF-22)", () => {
  it("mirrors the entries and allocations, restores the open amounts and is idempotent", async () => {
    const { accountId, a, b } = await twoInvoices();
    const p = pay(accountId, 150_000n);
    const posted = await p.run();
    const before = await balance(accountId);
    const rev = await reverse(p.input.paymentEventId);
    expect(rev).toMatchObject({ replayed: false, reversesTransactionId: posted.transactionId, amount: 150_000n });
    expect(await balance(accountId)).toBe(before + 150_000n);
    expect(await balance(accountId)).toBe(2n * BILL);
    expect(await reverse(p.input.paymentEventId)).toMatchObject({ replayed: true, transactionId: rev.transactionId });
    expect(await env.rows(sql`select 1 from billing.ledger_transaction where source_ref = ${p.input.paymentEventId}`)).toHaveLength(2);
    const rows = await allocationRows(p.input.paymentEventId);
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.reverses_allocation_id)).toHaveLength(2);
    // The invoices are open again: a new payment allocates from the oldest once more.
    const next = await pay(accountId, 1_000n).run();
    expect(next.allocations.map((x) => x.documentId)).toEqual([a]);
    expect(b).toBeTruthy();
  });

  it("answers NOT_FOUND for an event never posted and refuses a blank reason", async () => {
    await expectCode(reverse(randomUUID()), "NOT_FOUND");
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 1_000n);
    await p.run();
    await expectCode(reverse(p.input.paymentEventId, "  "), "BAD_REQUEST");
  });

  it("shows on the statement as a payment and a settled reversal pair", async () => {
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 30_000n);
    await p.run();
    await reverse(p.input.paymentEventId);
    const statement = await env.admin.billing.statement({ accountId });
    expect(statement.items.map((i) => i.lineType)).toEqual(["invoice", "invoice", "payment", "reversal"]);
    const [, , payment, reversal] = statement.items;
    expect(payment!.amount).toBe(-30_000n);
    expect(reversal!.amount).toBe(30_000n);
    expect(reversal!.linkedTo).toBe(payment!.key);
    expect(payment!.pair).toMatchObject({ role: "original", settled: true });
    expect(collapsePairs(statement.items).map((i) => i.lineType)).toEqual(["invoice", "invoice"]);
    expect(statement.closingBalance).toBe(2n * BILL);
  });
});

describe("statement for a range of dates (B-17, NF-33)", () => {
  const paidOn = addDays(TODAY, -10);
  /** Two invoices today and a payment dated ten days ago that was reversed today: a pair on two dates. */
  async function splitPair() {
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 30_000n, { receivedOn: paidOn });
    await p.run();
    await reverse(p.input.paymentEventId);
    return accountId;
  }
  const of = (accountId: string, window: { from?: string; to?: string; limit?: number; offset?: number } = {}) => env.admin.billing.statement({ accountId, ...window });

  it("runs the balance over every posting and opens a range with what was owed before it", async () => {
    const accountId = await splitPair();
    const later = await of(accountId, { from: TODAY, to: TODAY });
    expect(later.items.map((i) => i.lineType)).toEqual(["invoice", "invoice", "reversal"]);
    expect(later.openingBalance).toBe(-30_000n);
    expect(later.items[0]!.runningBalance).toBe(later.openingBalance + later.items[0]!.amount);
    expect(later.closingBalance).toBe(2n * BILL);
    const earlier = await of(accountId, { to: addDays(TODAY, -1) });
    expect(earlier).toMatchObject({ openingBalance: 0n, closingBalance: -30_000n, truncated: false });
    expect(earlier.items.map((i) => i.lineType)).toEqual(["payment"]);
  });

  it("holds the balance still over dates without a posting", async () => {
    const accountId = await splitPair();
    const gap = await of(accountId, { from: addDays(TODAY, -9), to: addDays(TODAY, -2) });
    expect(gap).toMatchObject({ items: [], openingBalance: -30_000n, closingBalance: -30_000n, truncated: false });
    expect(await of(accountId, { to: addDays(TODAY, -11) })).toMatchObject({ items: [], openingBalance: 0n, closingBalance: 0n });
    expect(await of(accountId, { from: addDays(TODAY, 1) })).toMatchObject({ items: [], openingBalance: 2n * BILL, closingBalance: 2n * BILL });
    expect(await of(env.newAccount())).toMatchObject({ items: [], openingBalance: 0n, closingBalance: null });
  });

  it("collapses a pair only when both halves are in the range", async () => {
    const accountId = await splitPair();
    expect(collapsePairs((await of(accountId)).items).map((i) => i.lineType)).toEqual(["invoice", "invoice"]);
    const reversalOnly = await of(accountId, { from: TODAY });
    expect(collapsePairs(reversalOnly.items).map((i) => i.lineType)).toEqual(["invoice", "invoice", "reversal"]);
    expect(reversalOnly.items.at(-1)!.pair).toMatchObject({ role: "offset", settled: false });
    const paymentOnly = await of(accountId, { to: paidOn });
    expect(collapsePairs(paymentOnly.items).map((i) => i.lineType)).toEqual(["payment"]);
    // A page that cuts the pair in two splits it as a date does.
    const page = await of(accountId, { limit: 1 });
    expect(page.truncated).toBe(true);
    expect(collapsePairs(page.items).map((i) => i.lineType)).toEqual(["payment"]);
  });

  it("says when rows are left out, and a later start reaches them", async () => {
    const accountId = await splitPair();
    const first = await of(accountId, { limit: 3 });
    expect(first.truncated).toBe(true);
    expect(first.closingBalance).toBe(first.items.at(-1)!.runningBalance);
    expect(await of(accountId, { limit: 4 })).toMatchObject({ truncated: false, closingBalance: 2n * BILL });
    expect(await of(accountId, { from: TODAY, limit: 3 })).toMatchObject({ truncated: false, closingBalance: 2n * BILL });
  });

  it("describes a voided bill on its own row, whatever the dates", async () => {
    const { accountId, a } = await twoInvoices();
    await env.admin.billing.documents.void({ idempotencyKey: `void-${a}`, documentId: a, reason: "Entered in error" });
    const { items } = await of(accountId, { from: TODAY });
    const original = items.find((i) => i.documentId === a)!;
    expect(original).toMatchObject({ reversed: true, finalBill: false, reverses: null });
    expect(original.periodTo).toMatch(/^2025-02-/);
    expect(items.find((i) => i.reverses?.id === a)!.reverses!.number).toBe(original.documentNumber);
  });

  it("refuses a start after the end and a date that does not exist", async () => {
    const accountId = env.newAccount();
    await expectCode(of(accountId, { from: TODAY, to: addDays(TODAY, -1) }), "BAD_REQUEST", /start date/);
    await expectCode(of(accountId, { from: "2026-02-30" }), "BAD_REQUEST");
  });
});

describe("database guarantees", () => {
  it("allocations are insert-only for the app role and a reversing row must mirror its original", async () => {
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 20_000n);
    const posted = await p.run();
    const [orig] = await allocationRows(p.input.paymentEventId);
    expect(orig).toBeTruthy();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`update billing.payment_allocation set amount = 1 where payment_event_id = ${p.input.paymentEventId}`))).rejects.toThrow();
    await expect(withTenant(env.t.app, env.orgA, (tx) => tx.execute(sql`delete from billing.payment_allocation where payment_event_id = ${p.input.paymentEventId}`))).rejects.toThrow();
    await expect(
      withTenant(env.t.app, env.orgA, (tx) =>
        tx.execute(sql`insert into billing.payment_allocation (organization_id, payment_event_id, transaction_id, account_id, kind, document_id, currency, amount, reverses_allocation_id)
          select organization_id, payment_event_id, transaction_id, account_id, kind, document_id, currency, amount - 1, id from billing.payment_allocation where payment_event_id = ${p.input.paymentEventId}`),
      ),
    ).rejects.toThrow();
    expect(posted.transactionId).toBeTruthy();
  });

  it("another organization cannot see the allocations (RLS)", async () => {
    const { accountId } = await twoInvoices();
    const p = pay(accountId, 20_000n);
    await p.run();
    const seen = await withTenant(env.t.app, env.orgB, (tx) => tx.execute(sql`select 1 from billing.payment_allocation where payment_event_id = ${p.input.paymentEventId}`));
    expect(seen).toHaveLength(0);
  });
});

describe("aging by open item (P-04)", () => {
  it("ages what is left open on each invoice, not the newest charges", async () => {
    const { accountId } = await twoInvoices();
    // Both invoices are dated today; pay the second by naming it: the first stays open in full.
    const rows = async (asOf?: string) =>
      (await env.admin.reports.run({ key: "billing.receivables_aging", params: { groupBy: ["accountId", "bucket"], ...(asOf ? { asOf } : {}) } })).rows.filter((r) => r.accountId === accountId);
    expect(await rows()).toEqual([expect.objectContaining({ bucket: "0-30", outstanding: 2n * BILL })]);
    const later = addDays(TODAY, 45);
    expect(await rows(later)).toEqual([expect.objectContaining({ bucket: "31-60", outstanding: 2n * BILL })]);
    const p = pay(accountId, BILL + 10_000n);
    await p.run();
    expect(await rows()).toEqual([expect.objectContaining({ bucket: "0-30", outstanding: BILL - 10_000n })]);
    await reverse(p.input.paymentEventId);
    expect(await rows()).toEqual([expect.objectContaining({ outstanding: 2n * BILL })]);
    // Paid in full: the account drops out of the report.
    await pay(accountId, 2n * BILL).run();
    expect(await rows()).toEqual([]);
  });
});
