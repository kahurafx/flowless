import { unstable_rethrow } from "next/navigation";
import { getLang, isOrgCode, portalApi, portalPath, type PortalApi } from "@/data/portal/session";
import { day, moment, money } from "@/lib/portal/format";
import { errorKind } from "@/lib/portal/errors";
import { t } from "@/lib/portal/i18n";
import { BILL_STATUS, uuidParam } from "@/lib/portal/view";
import { STATEMENT_RANGE_PROBLEM, statementRange } from "@/lib/statement-range";
import { billPdf, receiptPdf, statementPdf, type PdfContext } from "./documents";
import { errorResponse, notFoundResponse, pdfResponse, refuse } from "./respond";

/*
 * The customer's PDFs (P-10, U-01). Every read is the portal's own, so a customer gets only what their pages
 * show, in the language they chose, headed with the utility's portal name and contacts.
 */

type Context = (sender?: { terms?: string | null }) => Promise<PdfContext>;

async function answer(orgCode: string, work: (api: PortalApi, context: Context) => Promise<Response>): Promise<Response> {
  if (!isOrgCode(orgCode)) return notFoundResponse();
  const lang = await getLang();
  const api = await portalApi();
  try {
    // The public read: an unknown or unlicensed organization is not found, and so is one that has switched customer PDFs off (K-10).
    const brand = await api.portal.public.branding({ orgCode });
    if (!brand.portalPdf) return notFoundResponse();
    const context: Context = async (extra) => ({
      lang,
      sender: { name: brand.displayName, phone: brand.supportPhone, email: brand.supportEmail, ...extra },
      format: { money: (minor, currency) => money(minor, currency, lang), day: (value) => day(value, lang), moment: (value) => moment(value, lang, brand.timeZone) },
    });
    return await work(api, context);
  } catch (error) {
    unstable_rethrow(error);
    // A missing or ended session goes where the pages send it: the stale cookie is cleared, then sign-in.
    if (errorKind(error) === "unauthorized") return new Response(null, { status: 303, headers: { Location: portalPath(orgCode, "/session-ended"), "Cache-Control": "private, no-store" } });
    return errorResponse(error);
  }
}

/** The name of the viewer's customer that held the account; none when it could be either of two. */
async function holderName(api: PortalApi, accountId: string): Promise<string | null> {
  const me = await api.portal.me();
  const held = new Set(me.accounts.filter((a) => a.accountId === accountId).map((a) => a.customerId));
  return held.size === 1 ? (me.customers.find((c) => held.has(c.id))?.name ?? null) : null;
}

export function portalBillPdf(request: Request, orgCode: string, id: string): Promise<Response> {
  return answer(orgCode, async (api, context) => {
    if (!uuidParam(id)) return notFoundResponse();
    const { from, billedTo, bill } = await api.portal.bills.print({ id });
    const base = await context({ terms: from.terms });
    const status = BILL_STATUS[bill.status];
    const model = billPdf(base, { billedTo, bill: { ...bill, status: status ? t(base.lang, status.key) : bill.status, voided: bill.status === "voided" } });
    return pdfResponse(request, model, bill.number);
  });
}

export function portalReceiptPdf(request: Request, orgCode: string, id: string): Promise<Response> {
  return answer(orgCode, async (api, context) => {
    if (!uuidParam(id)) return notFoundResponse();
    const payment = await api.portal.payments.get({ id });
    if (!payment.receipt) return notFoundResponse();
    const model = receiptPdf(await context(), {
      customerName: await holderName(api, payment.accountId),
      accountNumber: payment.accountNumber,
      number: payment.receipt.number,
      issuedAt: payment.receipt.issuedAt,
      paidAt: payment.date,
      amount: payment.amount,
      currency: payment.currency,
      channel: payment.channel,
      reference: payment.reference,
      reversed: payment.status === "reversed",
    });
    return pdfResponse(request, model, `receipt-${payment.receipt.number}`);
  });
}

/** The statement for the page's account and dates (`?account=&from=&to=`). */
export function portalStatementPdf(request: Request, orgCode: string): Promise<Response> {
  return answer(orgCode, async (api, context) => {
    const query = new URL(request.url).searchParams;
    const accountId = uuidParam(query.get("account") ?? undefined);
    const typed = (name: string) => (query.getAll(name).length > 1 ? query.getAll(name) : (query.get(name) ?? undefined));
    const { from, to, problem } = statementRange(typed("from"), typed("to"));
    if (problem) return refuse(400, STATEMENT_RANGE_PROBLEM[problem]);
    if (!accountId) return notFoundResponse();
    const statement = await api.portal.bills.statement({ accountId, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    const model = statementPdf(await context(), {
      customerName: await holderName(api, accountId),
      accountNumber: statement.accountNumber,
      currency: statement.currency,
      from,
      to,
      createdAt: new Date(),
      openingBalance: statement.openingBalance,
      closingBalance: statement.closingBalance,
      truncated: statement.truncated,
      items: statement.items,
    });
    return pdfResponse(request, model, `statement-${statement.accountNumber}`);
  });
}
