import { unstable_rethrow } from "next/navigation";
import { connection } from "next/server";
import { accountNumberFrom } from "@/data/accounts";
import { STATEMENT_LIMIT } from "@/data/billing";
import { getApi, getSession } from "@/data/session";
import { asMoney, documentKindLabel, formatDay, statementRowsFor } from "@/lib/billing-view";
import { formatWhen } from "@/lib/dates";
import { PAYMENT_CHANNEL_LABELS } from "@/lib/payments-view";
import { errorCode } from "@/lib/portal/errors";
import { uuidParam } from "@/lib/portal/view";
import { STAFF_STATEMENT_PARAMS, STATEMENT_RANGE_PROBLEM, statementRange } from "@/lib/statement-range";
import { formatMoney, todayIn } from "@flowless/shared-types";
import { billPdf, receiptPdf, statementPdf, type PdfContext } from "./documents";
import { errorResponse, notFoundResponse, pdfResponse, refuse } from "./respond";

/*
 * The staff PDFs (P-10, B-17). Authorisation is the procedures': licence, permission and scope (K-03, K-04).
 * The sender is the organization's own name; nothing here reads the portal module, which may be unlicensed.
 */

type Api = Awaited<ReturnType<typeof getApi>>["api"];

async function answer(work: (api: Api, context: PdfContext, timeZone: string) => Promise<Response>): Promise<Response> {
  await connection();
  // Redirects to sign-in when there is no staff session.
  const { api } = await getApi();
  try {
    const { organization } = await getSession();
    const { locale, timeZone } = organization.settings;
    // Switched off for the organization (K-10): there is no PDF to find.
    if (!organization.settings.staffPdf) return notFoundResponse();
    const context: PdfContext = {
      lang: "en",
      sender: { name: organization.name },
      format: {
        money: (minor, currency) => formatMoney(asMoney(minor, currency), locale),
        day: (value) => formatDay(value, locale),
        moment: (value) => formatWhen(value, locale, timeZone),
      },
    };
    return await work(api, context, timeZone);
  } catch (error) {
    unstable_rethrow(error);
    return errorResponse(error);
  }
}

/** The value, or null where the member may not see it or it does not exist. */
const visible = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error: unknown) => {
    if (errorCode(error) === "NOT_FOUND" || errorCode(error) === "FORBIDDEN") return null;
    throw error;
  });

/** An invoice, credit note, debit note or reversal. Staff notes and tariff detail are left out: it may reach the customer. */
export function staffDocumentPdf(request: Request, number: string, id: string): Promise<Response> {
  return answer(async (api, context) => {
    if (!uuidParam(id)) return notFoundResponse();
    const [account, doc] = await Promise.all([api.accounts.get({ number: accountNumberFrom(number) }), api.billing.documents.get({ id })]);
    if (doc.accountId !== account.id) return notFoundResponse();
    // Who it was billed to, who may no longer hold the account (C-10). No name rather than the wrong one.
    const billed = !doc.customerId || doc.customerId === account.customerId ? account.customerName : ((await visible(api.accounts.customers.get({ id: doc.customerId })))?.name ?? null);
    const relatedId = doc.relatedDocumentId ?? doc.reversesDocumentId;
    const related = relatedId ? await visible(api.billing.documents.get({ id: relatedId })) : null;
    const model = billPdf(context, {
      billedTo: { name: billed, accountNumber: account.number },
      bill: {
        ...doc,
        kindLabel: documentKindLabel[doc.kind],
        voided: doc.reversedByDocumentId !== null,
        relatedNumber: related?.number ?? null,
        lines: doc.lines.map((l) => ({ description: l.description, units: l.quantity, rate: l.unitRate, amount: l.amount })),
      },
    });
    return pdfResponse(request, model, doc.number);
  });
}

/**
 * The account's statement as the customer sees it (settled pairs collapsed, B-17), for the account page's
 * dates (`?statementFrom=&statementTo=`).
 */
export function staffStatementPdf(request: Request, number: string): Promise<Response> {
  return answer(async (api, context) => {
    const query = new URL(request.url).searchParams;
    const typed = (name: string) => (query.getAll(name).length > 1 ? query.getAll(name) : (query.get(name) ?? undefined));
    const { from, to, problem } = statementRange(typed(STAFF_STATEMENT_PARAMS.from), typed(STAFF_STATEMENT_PARAMS.to));
    if (problem) return refuse(400, STATEMENT_RANGE_PROBLEM[problem]);
    const account = await api.accounts.get({ number: accountNumberFrom(number) });
    const [statement, balance] = await Promise.all([
      api.billing.statement({ accountId: account.id, limit: STATEMENT_LIMIT, ...(from ? { from } : {}), ...(to ? { to } : {}) }),
      api.billing.balance({ accountId: account.id }),
    ]);
    const model = statementPdf(context, {
      customerName: account.customerName,
      accountNumber: account.number,
      currency: statement.currency,
      from,
      to,
      createdAt: new Date(),
      openingBalance: statement.openingBalance,
      closingBalance: statement.closingBalance,
      ...(statement.truncated ? { currentBalance: balance.balance } : {}),
      truncated: statement.truncated,
      items: statementRowsFor(statement.items, "customer").map((r) => ({ date: r.effectiveOn, type: r.lineType, documentNumber: r.documentNumber, amount: r.amount, runningBalance: r.runningBalance })),
    });
    const dates = [from && `from-${from}`, to && `to-${to}`].filter(Boolean).join("-");
    return pdfResponse(request, model, `statement-${account.number}${dates ? `-${dates}` : ""}`);
  });
}

/**
 * Who held the account on the day (C-10), by name; the first holder also owns what is dated before them. No name
 * where the member may not read it, rather than the present holder's.
 */
async function holderNameOn(api: Api, account: { id: string; currentName: string | null }, day: string): Promise<string | null> {
  const holders = await visible(api.accounts.holders.list({ accountId: account.id }));
  if (!holders) return null;
  const holder = holders.findLast((h) => h.validFrom <= day) ?? holders[0];
  // The last period is the present holder's, whose name the payment already carries.
  if (!holder || holder.customerId === holders.at(-1)!.customerId) return account.currentName;
  return (await visible(api.accounts.customers.get({ id: holder.customerId })))?.name ?? null;
}

/** A payment's receipt (P-10). A payment without one has no receipt PDF. */
export function staffReceiptPdf(request: Request, paymentEventId: string): Promise<Response> {
  return answer(async (api, context, timeZone) => {
    if (!uuidParam(paymentEventId)) return notFoundResponse();
    const { payment, receipt } = await api.payments.get({ paymentEventId });
    if (!receipt) return notFoundResponse();
    const customerName = payment.accountId ? await holderNameOn(api, { id: payment.accountId, currentName: payment.customerName }, todayIn(timeZone, payment.occurredAt)) : null;
    const model = receiptPdf(context, {
      customerName,
      accountNumber: payment.accountNumber,
      number: receipt.number,
      issuedAt: receipt.issuedAt,
      paidAt: payment.occurredAt,
      amount: payment.amount,
      currency: payment.currency,
      channel: PAYMENT_CHANNEL_LABELS[payment.channel],
      reference: payment.providerReference,
      reversed: payment.state === "reversed",
    });
    return pdfResponse(request, model, `receipt-${receipt.number}`);
  });
}
