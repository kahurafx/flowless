import type { StatementLineType } from "@flowless/shared-types";
import { t, type Key } from "@/lib/portal/i18n";
import type { Lang } from "@/lib/portal/format";
import { BILL_KIND } from "@/lib/portal/view";
import type { PdfModel } from "./render";

/*
 * What each PDF says (P-10, B-17, U-01): receipts, invoices and notes, and customer statements, for
 * staff and the portal alike. The caller formats money, calendar days and moments the way its own
 * screens do (NF-33); staff documents use the English labels.
 */

export interface PdfFormat {
  /** Minor units, never converted to a number. */
  money: (minor: bigint, currency: string) => string;
  /** A calendar day, `YYYY-MM-DD`. */
  day: (value: string) => string;
  /** A moment, in the organization's time zone. */
  moment: (value: Date) => string;
}

export interface PdfContext {
  lang: Lang;
  format: PdfFormat;
  sender: { name: string; phone?: string | null; email?: string | null; terms?: string | null };
}

const frame = ({ lang, sender }: PdfContext, recipient: { name: string | null; accountNumber: string | null }, recipientLabel: Key) => ({
  parties: [
    { label: t(lang, "bills.from"), lines: [sender.name, sender.phone ?? "", sender.email ?? ""] },
    {
      label: t(lang, recipientLabel),
      lines: [recipient.name ?? "", recipient.accountNumber ? t(lang, "home.account", { number: recipient.accountNumber }) : ""],
    },
  ],
  pageLabel: (page: number, pages: number) => t(lang, "pdf.page", { page, pages }),
  replacedNote: t(lang, "pdf.replaced"),
});

export interface BillPdfInput {
  billedTo: { name: string | null; accountNumber: string };
  bill: {
    kind: string;
    /** What the screen calls this document, where it differs from the portal's words (staff say "Invoice"). */
    kindLabel?: string;
    number: string;
    issuedOn: string;
    dueOn: string | null;
    periodFrom: string | null;
    periodTo: string | null;
    currency: string;
    total: bigint;
    /** Left out where the screen does not show it (staff documents). */
    outstanding?: bigint;
    status?: string | null;
    /** Reversed or voided: it must not be paid or relied on. */
    voided: boolean;
    relatedNumber?: string | null;
    lines: readonly { description: string; units: string | null; rate: bigint | null; amount: bigint }[];
  };
}

export function billPdf(context: PdfContext, { billedTo, bill }: BillPdfInput): PdfModel {
  const { lang, format } = context;
  const money = (v: bigint) => format.money(v, bill.currency);
  const kind = bill.kindLabel ?? t(lang, BILL_KIND[bill.kind] ?? "bills.kind.invoice");
  const facts: [string, string][] = [[t(lang, "bills.issued"), format.day(bill.issuedOn)]];
  if (bill.dueOn) facts.push([t(lang, "bills.due"), format.day(bill.dueOn)]);
  if (bill.periodFrom || bill.periodTo) {
    const ends = [bill.periodFrom, bill.periodTo].filter((d): d is string => !!d).map(format.day);
    facts.push([t(lang, "bills.period"), ends.join(" - ")]);
  }
  if (bill.status) facts.push([t(lang, "bills.status"), bill.status]);
  const totals: [string, string][] = [[t(lang, "bills.total"), money(bill.total)]];
  if (bill.outstanding !== undefined) totals.push([t(lang, "bills.outstanding"), money(bill.outstanding)]);
  const notes = [bill.relatedNumber ? t(lang, "bills.related", { number: bill.relatedNumber }) : "", context.sender.terms ?? ""];
  return {
    ...frame(context, billedTo, "bills.to"),
    title: `${kind} ${bill.number}`,
    mark: bill.voided ? t(lang, "pdf.voided") : undefined,
    facts,
    table: {
      columns: [
        { header: t(lang, "bills.line.description"), width: 0.46 },
        { header: t(lang, "bills.line.units"), width: 0.13, align: "right" },
        { header: t(lang, "bills.line.rate"), width: 0.19, align: "right" },
        { header: t(lang, "bills.line.amount"), width: 0.22, align: "right" },
      ],
      rows: bill.lines.map((l) => [l.description, l.units ?? "", l.rate === null ? "" : money(l.rate), money(l.amount)]),
    },
    totals,
    notes: notes.filter(Boolean),
  };
}

export interface ReceiptPdfInput {
  customerName: string | null;
  accountNumber: string | null;
  number: string;
  issuedAt: Date;
  paidAt: Date;
  amount: bigint;
  currency: string;
  channel: string;
  reference: string;
  /** The payment was reversed or the receipt cancelled: the receipt no longer proves payment. */
  reversed: boolean;
}

export function receiptPdf(context: PdfContext, input: ReceiptPdfInput): PdfModel {
  const { lang, format } = context;
  return {
    ...frame(context, { name: input.customerName, accountNumber: input.accountNumber }, "pdf.receivedFrom"),
    title: `${t(lang, "payments.receipt")} ${input.number}`,
    mark: input.reversed ? t(lang, "pdf.paymentReversed") : undefined,
    facts: [
      [t(lang, "payments.receiptNumber"), input.number],
      [t(lang, "bills.issued"), format.moment(input.issuedAt)],
      [t(lang, "payments.date"), format.moment(input.paidAt)],
      [t(lang, "payments.channel"), input.channel],
      [t(lang, "payments.reference"), input.reference],
    ],
    totals: [[t(lang, "payments.amount"), format.money(input.amount, input.currency)]],
  };
}

export interface StatementPdfInput {
  customerName: string | null;
  accountNumber: string;
  currency: string;
  from?: string | undefined;
  to?: string | undefined;
  createdAt: Date;
  openingBalance: bigint | null;
  closingBalance: bigint | null;
  /** The balance today, given where a cut-off statement's closing figure is not it. */
  currentBalance?: bigint | undefined;
  /** The source statement did not hold every posting. */
  truncated: boolean;
  /** The customer's rows (settled pairs already collapsed), oldest first. */
  items: readonly { date: string; type: StatementLineType; documentNumber: string | null; amount: bigint; runningBalance: bigint }[];
}

export function statementPdf(context: PdfContext, input: StatementPdfInput): PdfModel {
  const { lang, format } = context;
  const money = (v: bigint | null) => (v === null ? "-" : format.money(v, input.currency));
  const range =
    input.from && input.to
      ? t(lang, "pdf.range", { from: format.day(input.from), to: format.day(input.to) })
      : input.from
        ? t(lang, "pdf.rangeFrom", { from: format.day(input.from) })
        : input.to
          ? t(lang, "pdf.rangeTo", { to: format.day(input.to) })
          : t(lang, "pdf.rangeAll");
  const truncated = input.truncated ? t(lang, "pdf.truncated") : null;
  const facts: [string, string][] = [
    [t(lang, "pdf.dates"), range],
    [t(lang, "pdf.created"), format.moment(input.createdAt)],
    [t(lang, "statements.opening"), money(input.openingBalance)],
  ];
  // Said before the rows, so it cannot be missed.
  if (truncated) facts.push([t(lang, "pdf.incomplete"), truncated]);
  const totals: [string, string][] = [[t(lang, "statements.closing"), money(input.closingBalance)]];
  if (input.currentBalance !== undefined) totals.push([t(lang, "pdf.currentBalance"), money(input.currentBalance)]);
  return {
    ...frame(context, { name: input.customerName, accountNumber: input.accountNumber }, "pdf.holder"),
    title: t(lang, "statements.caption", { number: input.accountNumber }),
    facts,
    table: {
      columns: [
        { header: t(lang, "statements.date"), width: 0.17 },
        { header: t(lang, "statements.what"), width: 0.39 },
        { header: t(lang, "statements.amount"), width: 0.22, align: "right" },
        { header: t(lang, "statements.running"), width: 0.22, align: "right" },
      ],
      rows: input.items.map((row) => [
        format.day(row.date),
        [t(lang, `pdf.line.${row.type}`), row.documentNumber].filter(Boolean).join(" "),
        money(row.amount),
        money(row.runningBalance),
      ]),
      empty: t(lang, "statements.empty"),
    },
    totals,
    notes: truncated ? [truncated] : [],
  };
}
