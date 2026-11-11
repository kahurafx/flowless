import type { Transaction } from "@flowless/db";
import { document, legacyAdjustment, legacyBalance, LEGACY_ADJUSTMENT_TYPES, paymentAllocation, type DocumentLineType, type LegacyAdjustmentType, type LegacyReasonSource } from "@flowless/db/schema/billing";
import { and, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { UserActionEnv } from "../../kernel/action-env";
import { defineImportLoader, type CommitResult, type EntityLoader, type GroupIssue } from "../../kernel/import-loader-registry";
import { RowReader } from "../../kernel/import-values";
import { invoiceTypeIdByCode } from "../tariffs";
import type { DraftLine } from "./mapping";
import { assertInLegacyWindow, isReversed, legacyWindowOf, postImportedPair, reverseImportedPair } from "./legacy";
import { documentById, lockAccount, postDraft } from "./post";
import { voidDocument } from "./reversal";
import { organizationCurrency, todayOf } from "./usage";

/*
 * Import loaders owned by Billing (Q-03 to Q-07): opening balances, invoice history and adjustment history. All of
 * them append to the sub-ledger with source `migration` and the original date, through the same writers as live
 * postings; no billing run, notification or invoice is produced for an opening balance, and every event is replay-only
 * (the import env). Money is exact: major units with at most two decimals, or `_minor` columns, never a float. The
 * sign convention everywhere: positive = the customer owes more.
 *
 * Rollback never updates or deletes posted money: it adds reversal entries (documents are voided, document-less
 * postings are mirrored) and is refused, with the reason per row, when other activity depends on what it would undo.
 */

const message = (error: unknown) => (error instanceof TRPCError ? error.message : error instanceof Error ? error.message : String(error));
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const ROLLBACK_REASON = "Import rolled back";

/* ---------- opening balances ---------- */

interface OpeningMapped {
  account_legacy_id: string;
  cutover_date: string;
  opening_date: string;
  amount: string;
  closing: string | null;
}

export const openingBalancesLoader = defineImportLoader({
  entity: "opening_balances",
  module: "billing",
  group: {
    key: "account_legacy_id",
    check: (rows): GroupIssue[] => (rows.length > 1 ? rows.slice(1).map((r) => ({ legacyId: r.legacyId, column: "account_legacy_id", message: `Account ${r.mapped.account_legacy_id} already has an opening balance on row ${rows[0]!.rowNumber} of this file: one per account` })) : []),
  },
  columns: [
    { key: "account_legacy_id", label: "Account legacy ID", required: true, description: "The account (in this batch or imported before).", example: "A1" },
    { key: "cutover_date", label: "Cutover date", required: true, description: "The legacy system's cutover: the date of its closing balance. History is not accepted after it.", example: "2024-06-30" },
    { key: "opening_date", label: "Opening date", required: false, description: "The date the opening balance stands at (default: the cutover date). With history (tier B or C) use the day before the history starts.", example: "2023-12-31" },
    { key: "opening_balance", label: "Opening balance", required: false, description: "Major units, at most 2 decimals; positive = the customer owes, negative = in credit. Give this or opening_balance_minor.", example: "1250.50" },
    { key: "opening_balance_minor", label: "Opening balance (minor units)", required: false, description: "Exact minor units, same sign convention.", example: "125050" },
    { key: "closing_balance", label: "Legacy closing balance", required: false, description: "What the legacy system shows at the cutover (major units). Not posted: the reconciliation gate compares it with the ledger. Default: not given.", example: "1196.00" },
    { key: "closing_balance_minor", label: "Legacy closing balance (minor units)", required: false, example: "119600" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const account = r.text("account_legacy_id", { required: true });
    const cutover = r.date("cutover_date", { required: true });
    const openingDate = r.date("opening_date");
    const amount = r.signedAmount("opening_balance", { required: true });
    const closing = r.signedAmount("closing_balance");
    if (cutover && cutover > tomorrow()) r.fail("cutover_date", "cutover_date is in the future");
    if (cutover && openingDate && openingDate > cutover) r.fail("opening_date", "opening_date is after the cutover date");
    if (account) {
      if (!(await ctx.exists("accounts", account))) r.fail("account_legacy_id", `Account "${account}" is not in this batch and was not imported before`);
      else if (row.legacy_id && !(await ctx.resolve("opening_balances", row.legacy_id.trim()))) {
        const id = await ctx.resolve("accounts", account);
        const w = id ? await legacyWindowOf(ctx.tx, id) : null;
        if (w) r.fail("account_legacy_id", `Account "${account}" already has an opening balance (cutover ${w.cutoverDate}) from an earlier import`);
      }
    }
    return r.done({ account_legacy_id: account, cutover_date: cutover, opening_date: openingDate ?? cutover, amount: amount?.toString() ?? null, closing: closing?.toString() ?? null });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as OpeningMapped;
      try {
        const id = await tx.transaction(async (nested) => {
          const accountId = await ctx.resolve("accounts", m.account_legacy_id);
          if (!accountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Account "${m.account_legacy_id}" has not been created` });
          await lockAccount(nested, accountId);
          const existing = await legacyWindowOf(nested, accountId);
          if (existing) throw new TRPCError({ code: "CONFLICT", message: `Account "${m.account_legacy_id}" already has an opening balance (cutover ${existing.cutoverDate})` });
          const currency = await organizationCurrency(nested);
          const amount = BigInt(m.amount);
          const transactionId =
            amount === 0n
              ? null
              : await postImportedPair(nested, {
                  organizationId: ctx.organizationId,
                  accountId,
                  currency,
                  entryType: "opening_balance",
                  effectiveOn: m.opening_date,
                  key: `import:${ctx.batchId}:opening:${row.legacyId}`,
                  description: `Opening balance from the legacy system (cutover ${m.cutover_date})`,
                  amount,
                  counter: "opening_clearing",
                  userId: ctx.actorUserId,
                  sourceRef: row.legacyId,
                });
          const [created] = await nested
            .insert(legacyBalance)
            .values({
              organizationId: ctx.organizationId,
              accountId,
              transactionId,
              currency,
              amount,
              openingDate: m.opening_date,
              cutoverDate: m.cutover_date,
              legacyClosing: m.closing === null ? null : BigInt(m.closing),
              legacyId: row.legacyId,
              batchId: ctx.batchId,
              createdByUserId: ctx.actorUserId,
            })
            .returning({ id: legacyBalance.id });
          const env: UserActionEnv = { ...ctx.env, tx: nested };
          await env.audit({ action: "billing.opening_balance_import", subjectType: "account", subjectId: accountId, after: { legacyId: row.legacyId, amount: m.amount, cutoverDate: m.cutover_date, openingDate: m.opening_date } });
          return created!.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    for (const item of items) {
      const [bal] = await tx.select().from(legacyBalance).where(eq(legacyBalance.id, item.flowlessId));
      if (!bal) continue;
      const [undone] = await tx.select({ id: legacyBalance.id }).from(legacyBalance).where(eq(legacyBalance.reversesBalanceId, bal.id));
      if (undone) continue;
      await lockAccount(tx, bal.accountId);
      const live = await tx.execute<{ n: number }>(sql`
        select count(distinct t.id)::int as n
          from billing.ledger_entry e join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
         where e.account_id = ${bal.accountId} and e.ledger_account = 'receivable' and t.source = 'live' and t.entry_type <> 'reversal'
           and not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = t.id)`);
      if ((live[0]?.n ?? 0) > 0) {
        blocked.push({ legacyId: item.legacyId, reason: `${live[0]!.n} posting${live[0]!.n === 1 ? " was" : "s were"} made on the account after the import` });
        continue;
      }
      const others = await tx.execute<{ n: number }>(sql`
        select count(distinct t.id)::int as n
          from billing.ledger_entry e join billing.ledger_transaction t on t.organization_id = e.organization_id and t.id = e.transaction_id
         where e.account_id = ${bal.accountId} and e.ledger_account = 'receivable' and t.source = 'migration' and t.entry_type not in ('opening_balance', 'reversal')
           and not exists (select 1 from billing.ledger_transaction r where r.reverses_transaction_id = t.id)`);
      if ((others[0]?.n ?? 0) > 0) {
        blocked.push({ legacyId: item.legacyId, reason: `imported invoices, payments or adjustments of the account (${others[0]!.n}) still depend on it` });
        continue;
      }
      const reversal = bal.transactionId
        ? await reverseImportedPair(tx, { organizationId: ctx.organizationId, transactionId: bal.transactionId, key: `import:${ctx.batchId}:opening:${item.legacyId}:reversal`, on: await todayOf(tx), reason: ROLLBACK_REASON, userId: ctx.actorUserId })
        : null;
      await tx.insert(legacyBalance).values({
        organizationId: ctx.organizationId,
        accountId: bal.accountId,
        transactionId: reversal,
        currency: bal.currency,
        amount: -bal.amount,
        openingDate: bal.openingDate,
        cutoverDate: bal.cutoverDate,
        legacyClosing: null,
        legacyId: bal.legacyId,
        batchId: ctx.batchId,
        reversesBalanceId: bal.id,
        createdByUserId: ctx.actorUserId,
      });
    }
    return { blocked };
  },
}) satisfies EntityLoader;

/* ---------- invoice history ---------- */

/** Legacy words for a line's kind; a word that is not listed is an error naming the accepted ones. */
export const LEGACY_LINE_WORDS: Readonly<Record<Exclude<DocumentLineType, "true_up" | "transfer">, readonly string[]>> = {
  consumption: ["consumption", "usage", "water", "metered", "water_usage"],
  standing: ["standing", "standing_charge", "fixed", "service_charge", "meter_rent"],
  charge: ["charge", "other", "levy", "sewer", "sewerage"],
  fee: ["fee", "connection", "reconnection", "application"],
  penalty: ["penalty", "late_fee", "interest", "surcharge"],
  deposit: ["deposit"],
  adjustment: ["adjustment"],
};
const lineTypeOf = (raw: string): DocumentLineType | null => {
  const word = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  for (const [type, words] of Object.entries(LEGACY_LINE_WORDS) as [DocumentLineType, readonly string[]][]) if (type === word || words.includes(word)) return type;
  return null;
};
const acceptedLineWords = Object.entries(LEGACY_LINE_WORDS).map(([t, w]) => `${w.join("/")} = ${t}`).join("; ");

const ISSUED_WORDS = ["issued", "open", "unpaid", "paid", "part_paid", "partially_paid", "overdue", "posted"];
const CANCELLED_WORDS = ["cancelled", "canceled", "void", "voided", "reversed"];

interface InvoiceLineMapped {
  invoice_legacy_id: string;
  account_legacy_id: string;
  invoice_number: string | null;
  issue_date: string;
  due_date: string | null;
  period_from: string | null;
  period_to: string | null;
  invoice_type_code: string | null;
  total: string | null;
  description: string;
  line_type: DocumentLineType;
  amount: string;
  quantity: string | null;
  tariff: string | null;
  charge_item: string | null;
}

export const invoiceHistoryLoader = defineImportLoader({
  entity: "invoice_history",
  module: "billing",
  group: {
    key: "invoice_legacy_id",
    async check(rows, ctx): Promise<GroupIssue[]> {
      const issues: GroupIssue[] = [];
      const first = rows[0]!;
      const head = first.mapped as unknown as InvoiceLineMapped;
      const same: (keyof InvoiceLineMapped)[] = ["account_legacy_id", "invoice_number", "issue_date", "due_date", "period_from", "period_to", "invoice_type_code", "total"];
      for (const r of rows.slice(1)) {
        const m = r.mapped as unknown as InvoiceLineMapped;
        const differs = same.find((k) => (m[k] ?? null) !== (head[k] ?? null));
        if (differs) issues.push({ legacyId: r.legacyId, column: differs, message: `${differs} differs from line ${first.legacyId} of invoice ${head.invoice_legacy_id}: every line of an invoice repeats the same header` });
      }
      const sum = rows.reduce((s, r) => s + BigInt((r.mapped as unknown as InvoiceLineMapped).amount), 0n);
      if (head.total !== null && BigInt(head.total) !== sum) issues.push({ legacyId: first.legacyId, column: "invoice_total", message: `invoice_total ${head.total} (minor units) is not the sum of the lines of invoice ${head.invoice_legacy_id}: ${sum}` });
      if (sum < 0n) issues.push({ legacyId: first.legacyId, column: "amount", message: `Invoice ${head.invoice_legacy_id} adds up to less than zero: a negative total is a credit, import it as an adjustment` });
      const done = await Promise.all(rows.map(async (r) => (await ctx.resolve("invoice_history", r.legacyId)) !== null));
      if (done.some(Boolean) && !done.every(Boolean)) issues.push({ legacyId: first.legacyId, message: `Some lines of invoice ${head.invoice_legacy_id} were imported before and some were not: import the whole invoice or none of it` });
      return issues;
    },
  },
  columns: [
    { key: "invoice_legacy_id", label: "Invoice legacy ID", required: true, description: "One row per invoice line; the lines of an invoice share this and repeat the header columns. legacy_id is the line's own id.", example: "INV-2024-0001" },
    { key: "account_legacy_id", label: "Account legacy ID", required: true, example: "A1" },
    { key: "invoice_number", label: "Legacy invoice number", required: false, description: "Kept in the document note; Flowless numbers imported invoices from the invoice type's sequence.", example: "KW/2024/0001" },
    { key: "issue_date", label: "Issue date", required: true, description: "Original date; between the opening date and the cutover date of the account's opening balance.", example: "2024-01-31" },
    { key: "due_date", label: "Due date", required: false, example: "2024-02-14" },
    { key: "period_from", label: "Period from", required: false, example: "2024-01-01" },
    { key: "period_to", label: "Period to", required: false, example: "2024-01-31" },
    { key: "status", label: "Legacy status", required: false, description: `${ISSUED_WORDS.join(", ")}: all import as issued (payments are imported as payments). Cancelled or void invoices have no effect on balances: leave them out.`, example: "paid" },
    { key: "invoice_type_code", label: "Invoice type code", required: false, description: "Tariffs invoice type (default usage).", example: "usage" },
    { key: "invoice_total", label: "Invoice total", required: false, description: "Checked against the sum of the lines (major units).", example: "1300.50" },
    { key: "invoice_total_minor", label: "Invoice total (minor units)", required: false, example: "130050" },
    { key: "line_description", label: "Line description", required: true, example: "Water 42 m3" },
    { key: "line_type", label: "Line type", required: false, description: `Default charge. ${acceptedLineWords}.`, example: "consumption" },
    { key: "amount", label: "Line amount", required: false, description: "Major units, may be negative for a discount line. Give this or amount_minor.", example: "1180.00" },
    { key: "amount_minor", label: "Line amount (minor units)", required: false, example: "118000" },
    { key: "quantity", label: "Quantity", required: false, description: "Units, up to 6 decimals.", example: "42" },
    { key: "tariff_legacy_id", label: "Tariff legacy ID", required: false, description: "A tariff version imported earlier; cited on the line (T-04).", example: "T1" },
    { key: "charge_item_legacy_id", label: "Charge item legacy ID", required: false, example: "CI2" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const invoice = r.text("invoice_legacy_id", { required: true });
    const account = r.text("account_legacy_id", { required: true });
    const number = r.text("invoice_number", { max: 60 });
    const issue = r.date("issue_date", { required: true });
    const due = r.date("due_date");
    const from = r.date("period_from");
    const to = r.date("period_to");
    const typeCode = r.text("invoice_type_code", { max: 60 });
    const description = r.text("line_description", { required: true, max: 500 });
    const lineRaw = r.text("line_type");
    const lineType = lineRaw ? lineTypeOf(lineRaw) : "charge";
    if (lineRaw && !lineType) r.fail("line_type", `line_type "${lineRaw}" is not known; use ${acceptedLineWords}`);
    const amount = r.signedAmount("amount", { required: true });
    const total = r.signedAmount("invoice_total");
    const qty = r.text("quantity");
    if (qty && !/^\d{1,14}(\.\d{1,6})?$/.test(qty)) r.fail("quantity", `quantity "${qty}" is not a number with at most 6 decimals`);
    const status = r.text("status");
    if (status) {
      const word = status.toLowerCase().replace(/[\s-]+/g, "_");
      if (CANCELLED_WORDS.includes(word)) r.fail("status", `status "${status}": a cancelled invoice has no effect on the balance; leave it out of the file`);
      else if (!ISSUED_WORDS.includes(word)) r.fail("status", `status "${status}" is not known; use ${ISSUED_WORDS.join(", ")}`);
    }
    if (issue && issue > tomorrow()) r.fail("issue_date", "issue_date is in the future");
    if (issue && due && due < issue) r.fail("due_date", "due_date is before issue_date");
    if ((from === null) !== (to === null)) r.fail(from ? "period_to" : "period_from", "Give both period_from and period_to, or neither");
    if (from && to && to < from) r.fail("period_to", "period_to is before period_from");
    const tariff = r.text("tariff_legacy_id");
    const charge = r.text("charge_item_legacy_id");
    if (account && !(await ctx.exists("accounts", account))) r.fail("account_legacy_id", `Account "${account}" is not in this batch and was not imported before`);
    if (tariff && !(await ctx.exists("tariffs", tariff))) r.fail("tariff_legacy_id", `Tariff "${tariff}" is not in this batch and was not imported before`);
    if (charge && !(await ctx.exists("charge_items", charge))) r.fail("charge_item_legacy_id", `Charge item "${charge}" is not in this batch and was not imported before`);
    return r.done({
      invoice_legacy_id: invoice,
      account_legacy_id: account,
      invoice_number: number,
      issue_date: issue,
      due_date: due,
      period_from: from,
      period_to: to,
      invoice_type_code: typeCode,
      total: total?.toString() ?? null,
      description,
      line_type: lineType,
      amount: amount?.toString() ?? null,
      quantity: qty,
      tariff,
      charge_item: charge,
    });
  },
  async commit(tx, rows, ctx) {
    const byInvoice = new Map<string, typeof rows[number][]>();
    for (const row of rows) {
      const key = (row.mapped as unknown as InvoiceLineMapped).invoice_legacy_id;
      byInvoice.set(key, [...(byInvoice.get(key) ?? []), row]);
    }
    const answers = new Map<string, CommitResult>();
    for (const [invoiceId, lines] of byInvoice) {
      const head = lines[0]!.mapped as unknown as InvoiceLineMapped;
      try {
        const documentId = await tx.transaction(async (nested) => {
          const accountId = await ctx.resolve("accounts", head.account_legacy_id);
          if (!accountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Account "${head.account_legacy_id}" has not been created` });
          await lockAccount(nested, accountId);
          await assertInLegacyWindow(nested, accountId, head.account_legacy_id, head.issue_date, `Invoice ${invoiceId}`);
          const typeCode = head.invoice_type_code ?? "usage";
          const invoiceTypeId = await invoiceTypeIdByCode(nested, ctx.organizationId, typeCode);
          if (!invoiceTypeId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `There is no invoice type "${typeCode}" in Tariffs` });
          const draftLines: DraftLine[] = [];
          for (const l of lines) {
            const m = l.mapped as unknown as InvoiceLineMapped;
            const tariffVersionId = m.tariff ? await ctx.resolve("tariffs", m.tariff) : null;
            const chargeItemId = m.charge_item ? await ctx.resolve("charge_items", m.charge_item) : null;
            if (m.tariff && !tariffVersionId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Tariff "${m.tariff}" has not been created` });
            if (m.charge_item && !chargeItemId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Charge item "${m.charge_item}" has not been created` });
            draftLines.push({
              lineType: m.line_type,
              description: m.description,
              quantity: m.quantity,
              amount: BigInt(m.amount),
              serviceFrom: m.period_from,
              serviceTo: m.period_to,
              tariffVersionId,
              chargeItemId,
              calculation: { legacy: { invoice: invoiceId, line: l.legacyId } },
              legacy: true,
            });
          }
          const env: UserActionEnv = { ...ctx.env, tx: nested };
          const posted = await postDraft(env, {
            kind: "invoice",
            entryType: "charge",
            invoiceTypeId,
            accountId,
            currency: await organizationCurrency(nested),
            lines: draftLines,
            issuedOn: head.issue_date,
            dueOn: head.due_date,
            note: `Legacy invoice ${head.invoice_number ?? invoiceId} (imported)`,
            idempotencyKey: `import:${ctx.batchId}:invoice:${invoiceId}`,
            source: "migration",
          });
          await env.audit({ action: "billing.invoice_history_import", subjectType: "document", subjectId: posted.document.id, after: { legacyInvoice: invoiceId, number: posted.document.number, total: posted.document.total.toString(), issuedOn: head.issue_date } });
          return posted.document.id;
        });
        for (const l of lines) answers.set(l.legacyId, { legacyId: l.legacyId, flowlessId: documentId });
      } catch (error) {
        for (const l of lines) answers.set(l.legacyId, { legacyId: l.legacyId, error: message(error) });
      }
    }
    return rows.map((r) => answers.get(r.legacyId)!);
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    const byDocument = new Map<string, string[]>();
    for (const item of items) byDocument.set(item.flowlessId, [...(byDocument.get(item.flowlessId) ?? []), item.legacyId]);
    for (const [documentId, legacy] of byDocument) {
      const reason = await invoiceBlocker(tx, documentId);
      if (reason === "reversed") continue;
      if (reason) {
        for (const l of legacy) blocked.push({ legacyId: l, reason });
        continue;
      }
      try {
        await tx.transaction((nested) => voidDocument({ ...ctx.env, tx: nested }, { idempotencyKey: `import:${ctx.batchId}:invoice:${documentId}:rollback`, documentId, reason: ROLLBACK_REASON }));
      } catch (error) {
        for (const l of legacy) blocked.push({ legacyId: l, reason: message(error) });
      }
    }
    return { blocked };
  },
}) satisfies EntityLoader;

/** Why an imported document cannot be undone now: 'reversed' when it already is, a sentence when others depend on it, else null. */
async function invoiceBlocker(tx: Transaction, documentId: string): Promise<string | null> {
  const [voided] = await tx.select({ id: document.id }).from(document).where(eq(document.reversesDocumentId, documentId));
  if (voided) return "reversed";
  const doc = await documentById(tx, documentId);
  const notes = await tx.select({ id: document.id, number: document.number }).from(document).where(and(eq(document.relatedDocumentId, documentId), sql`${document.kind} <> 'reversal'`));
  if (notes.length) {
    const reversed = await tx.select({ of: document.reversesDocumentId }).from(document).where(inArray(document.reversesDocumentId, notes.map((n) => n.id)));
    const live = notes.filter((n) => !reversed.some((r) => r.of === n.id));
    if (live.length) return `credit or debit notes (${live.map((n) => n.number).join(", ")}) were issued against ${doc.number}`;
  }
  const [alloc] = await tx
    .select({ net: sql<string>`coalesce(sum(case when ${paymentAllocation.reversesAllocationId} is null then ${paymentAllocation.amount} else -${paymentAllocation.amount} end), 0)::text` })
    .from(paymentAllocation)
    .where(eq(paymentAllocation.documentId, documentId));
  if (BigInt(alloc?.net ?? "0") !== 0n) return `payments are allocated to ${doc.number}`;
  return null;
}

/* ---------- adjustment history ---------- */

const TYPE_WORDS: Readonly<Record<LegacyAdjustmentType, readonly string[]>> = {
  credit_note: ["credit_note", "credit", "cn"],
  debit_note: ["debit_note", "debit", "dn"],
  write_off: ["write_off", "writeoff", "bad_debt"],
  rebate: ["rebate", "refund", "waiver"],
  other: ["other", "adjustment", "correction"],
};
const typeOf = (raw: string): LegacyAdjustmentType | null => {
  const word = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  for (const t of LEGACY_ADJUSTMENT_TYPES) if (t === word || TYPE_WORDS[t].includes(word)) return t;
  return null;
};
const acceptedTypeWords = LEGACY_ADJUSTMENT_TYPES.map((t) => `${TYPE_WORDS[t].join("/")} = ${t}`).join("; ");
const TYPE_LABEL: Readonly<Record<LegacyAdjustmentType, string>> = { credit_note: "Credit note", debit_note: "Debit note", write_off: "Write-off", rebate: "Rebate", other: "Adjustment" };

interface AdjustmentMapped {
  account_legacy_id: string;
  adjustment_date: string;
  type: LegacyAdjustmentType;
  amount: string;
  reason: string | null;
  reason_source: LegacyReasonSource;
  reference: string | null;
}

export const adjustmentHistoryLoader = defineImportLoader({
  entity: "adjustment_history",
  module: "billing",
  columns: [
    { key: "account_legacy_id", label: "Account legacy ID", required: true, example: "A1" },
    { key: "adjustment_date", label: "Adjustment date", required: true, description: "Original date; between the opening date and the cutover date of the account's opening balance.", example: "2024-03-15" },
    { key: "type", label: "Type", required: true, description: `${acceptedTypeWords}.`, example: "credit_note" },
    { key: "amount", label: "Amount", required: false, description: "Signed, major units: positive = the customer owes more (debit note), negative = less (credit note, write-off, rebate). Give this or amount_minor.", example: "-200.00" },
    { key: "amount_minor", label: "Amount (minor units)", required: false, example: "-20000" },
    { key: "reason", label: "Reason", required: false, description: "The reason the legacy system gave. Without one the narrative is used (inferred); without either the adjustment is flagged reason unknown (Q-07).", example: "Meter fault" },
    { key: "description", label: "Legacy narrative", required: false, description: "Free text from the legacy system, used as an inferred reason when reason is empty.", example: "CR - FAULTY METER JAN" },
    { key: "reference", label: "Legacy reference", required: false, example: "CN-0042" },
  ],
  async validate(row, ctx) {
    const r = new RowReader(row);
    const account = r.text("account_legacy_id", { required: true });
    const date = r.date("adjustment_date", { required: true });
    const typeRaw = r.text("type", { required: true });
    const type = typeRaw ? typeOf(typeRaw) : null;
    if (typeRaw && !type) r.fail("type", `type "${typeRaw}" is not known; use ${acceptedTypeWords}`);
    const amount = r.signedAmount("amount", { required: true });
    if (amount !== null) {
      if (amount === 0n) r.fail("amount", "amount cannot be zero");
      else if (type && ["credit_note", "write_off", "rebate"].includes(type) && amount > 0n) r.fail("amount", `A ${type.replace("_", " ")} reduces what the customer owes: give a negative amount`);
      else if (type === "debit_note" && amount < 0n) r.fail("amount", "A debit note adds to what the customer owes: give a positive amount");
    }
    const stated = r.text("reason", { max: 500 });
    const narrative = r.text("description", { max: 500 });
    const reference = r.text("reference", { max: 100 });
    if (date && date > tomorrow()) r.fail("adjustment_date", "adjustment_date is in the future");
    if (account && !(await ctx.exists("accounts", account))) r.fail("account_legacy_id", `Account "${account}" is not in this batch and was not imported before`);
    const reason = stated ?? narrative;
    const reasonSource: LegacyReasonSource = stated ? "stated" : narrative ? "inferred" : "unknown";
    return r.done({ account_legacy_id: account, adjustment_date: date, type, amount: amount?.toString() ?? null, reason, reason_source: reasonSource, reference });
  },
  async commit(tx, rows, ctx) {
    const out: CommitResult[] = [];
    for (const row of rows) {
      const m = row.mapped as unknown as AdjustmentMapped;
      try {
        const id = await tx.transaction(async (nested) => {
          const accountId = await ctx.resolve("accounts", m.account_legacy_id);
          if (!accountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Account "${m.account_legacy_id}" has not been created` });
          await lockAccount(nested, accountId);
          await assertInLegacyWindow(nested, accountId, m.account_legacy_id, m.adjustment_date, `Adjustment ${row.legacyId}`);
          const currency = await organizationCurrency(nested);
          const amount = BigInt(m.amount);
          const label = `${TYPE_LABEL[m.type]}${m.reference ? ` ${m.reference}` : ""}: ${m.reason ?? "reason unknown"}`;
          const key = `import:${ctx.batchId}:adjustment:${row.legacyId}`;
          let documentId: string | null = null;
          let transactionId: string;
          if (m.type === "write_off") {
            transactionId = await postImportedPair(nested, { organizationId: ctx.organizationId, accountId, currency, entryType: "write_off", effectiveOn: m.adjustment_date, key, description: label, amount, counter: "write_off_expense", userId: ctx.actorUserId, sourceRef: row.legacyId });
          } else {
            const invoiceTypeId = await invoiceTypeIdByCode(nested, ctx.organizationId, "adjustment");
            if (!invoiceTypeId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: 'There is no invoice type "adjustment" in Tariffs' });
            const env: UserActionEnv = { ...ctx.env, tx: nested };
            const posted = await postDraft(env, {
              kind: amount < 0n ? "credit_note" : "debit_note",
              entryType: amount < 0n ? "credit" : "adjustment",
              invoiceTypeId,
              accountId,
              currency,
              lines: [{ lineType: "adjustment", description: label, amount, chargeType: "adjustment", calculation: { legacy: { adjustment: row.legacyId, type: m.type } }, legacy: true }],
              issuedOn: m.adjustment_date,
              note: m.reason ?? "Reason unknown (legacy adjustment)",
              idempotencyKey: key,
              source: "migration",
            });
            documentId = posted.document.id;
            transactionId = posted.transactionId!;
          }
          const [created] = await nested
            .insert(legacyAdjustment)
            .values({ organizationId: ctx.organizationId, accountId, transactionId, documentId, adjustmentType: m.type, reason: m.reason, reasonSource: m.reason_source, currency, amount, effectiveOn: m.adjustment_date, legacyId: row.legacyId, batchId: ctx.batchId })
            .returning({ id: legacyAdjustment.id });
          await ctx.env.audit({ action: "billing.adjustment_history_import", subjectType: "account", subjectId: accountId, after: { legacyId: row.legacyId, type: m.type, amount: m.amount, reasonSource: m.reason_source } });
          return created!.id;
        });
        out.push({ legacyId: row.legacyId, flowlessId: id });
      } catch (error) {
        out.push({ legacyId: row.legacyId, error: message(error) });
      }
    }
    return out;
  },
  async rollback(tx, items, ctx) {
    const blocked: { legacyId: string; reason: string }[] = [];
    for (const item of items) {
      const [adj] = await tx.select().from(legacyAdjustment).where(eq(legacyAdjustment.id, item.flowlessId));
      if (!adj || (await isReversed(tx, adj.transactionId))) continue;
      if (adj.documentId) {
        const reason = await invoiceBlocker(tx, adj.documentId);
        if (reason === "reversed") continue;
        if (reason) {
          blocked.push({ legacyId: item.legacyId, reason });
          continue;
        }
        try {
          await tx.transaction((nested) => voidDocument({ ...ctx.env, tx: nested }, { idempotencyKey: `import:${ctx.batchId}:adjustment:${item.legacyId}:rollback`, documentId: adj.documentId!, reason: ROLLBACK_REASON }));
        } catch (error) {
          blocked.push({ legacyId: item.legacyId, reason: message(error) });
        }
      } else {
        await lockAccount(tx, adj.accountId);
        await reverseImportedPair(tx, { organizationId: ctx.organizationId, transactionId: adj.transactionId, key: `import:${ctx.batchId}:adjustment:${item.legacyId}:reversal`, on: await todayOf(tx), reason: ROLLBACK_REASON, userId: ctx.actorUserId });
      }
    }
    return { blocked };
  },
}) satisfies EntityLoader;

export const billingImportLoaders = [openingBalancesLoader, invoiceHistoryLoader, adjustmentHistoryLoader] as const;
