import { notFound } from "next/navigation";
import { Suspense } from "react";
import { BillLines } from "@/components/portal/bill-lines";
import { PrintButton } from "@/components/portal/print-button";
import { PortalPdfLinks } from "@/components/portal/pdf-links";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalPdfEnabled } from "@/data/portal/session";
import { day, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { BILL_KIND, BILL_STATUS, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("bills.printable");

// Paper: black on white, no menus (the shell hides its own header, menu and footer with print: variants).
const PRINT_CSS = "@media print{body{background:#fff!important;color:#000!important}main{padding:0!important}a{text-decoration:none;color:inherit}}";

export default function PrintBillPage({ params }: PageProps<"/portal/[orgCode]/bills/[id]/print">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <PrintBill params={params} />
    </Suspense>
  );
}

async function PrintBill({ params }: Pick<PageProps<"/portal/[orgCode]/bills/[id]/print">, "params">) {
  const { orgCode, id } = await params;
  const lang = await getLang();
  if (!uuidParam(id)) notFound();
  const result = await load(orgCode, (api) => api.portal.bills.print({ id }));
  if (!result.ok) {
    if (result.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "bills.title")} />;
  }
  const { from, billedTo, bill } = result.data;
  const status = BILL_STATUS[bill.status];
  return (
    <article aria-labelledby="bill-title" className="bg-card p-4 print:p-0">
      <style>{PRINT_CSS}</style>
      <div className="mb-4 flex flex-wrap gap-2 print:hidden">
        <PrintButton label={t(lang, "app.print")} />
        <PortalPdfLinks orgCode={orgCode} path={`/bills/${bill.id}/pdf`} lang={lang} />
        <ButtonLink href={portalPath(orgCode, `/bills/${bill.id}`)}>{t(lang, "app.back")}</ButtonLink>
      </div>
      <p className="mb-4 text-sm text-muted-foreground print:hidden">{t(lang, (await portalPdfEnabled(orgCode)) ? "bills.printHint" : "bills.printHintNoPdf")}</p>
      <header className="flex flex-wrap justify-between gap-4 border-b pb-4">
        <div>
          <p className="text-sm text-muted-foreground">{t(lang, "bills.from")}</p>
          <p className="text-lg font-semibold">{from.name}</p>
          {from.phone ? <p>{from.phone}</p> : null}
          {from.email ? <p>{from.email}</p> : null}
        </div>
        <div>
          <p className="text-sm text-muted-foreground">{t(lang, "bills.to")}</p>
          <p className="text-lg font-semibold">{billedTo.name ?? ""}</p>
          <p>{t(lang, "home.account", { number: billedTo.accountNumber })}</p>
        </div>
      </header>
      <h1 id="bill-title" className="mt-4 text-2xl font-semibold">
        {t(lang, BILL_KIND[bill.kind] ?? "bills.kind.invoice")} {bill.number}
      </h1>
      <dl className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <dt className="text-sm text-muted-foreground">{t(lang, "bills.issued")}</dt>
          <dd>{day(bill.issuedOn, lang)}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">{t(lang, "bills.due")}</dt>
          <dd>{bill.dueOn ? day(bill.dueOn, lang) : "-"}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">{t(lang, "bills.period")}</dt>
          <dd>{bill.periodFrom ? `${day(bill.periodFrom, lang)} - ${day(bill.periodTo, lang)}` : "-"}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">{t(lang, "bills.status")}</dt>
          <dd>{status ? t(lang, status.key) : bill.status}</dd>
        </div>
      </dl>
      <div className="mt-4">
        <BillLines lang={lang} currency={bill.currency} lines={bill.lines} />
      </div>
      <p className="mt-4 text-right text-lg">
        {t(lang, "bills.total")}: <strong className="tabular">{money(bill.total, bill.currency, lang)}</strong>
        <br />
        {t(lang, "bills.outstanding")}: <strong className="tabular">{money(bill.outstanding, bill.currency, lang)}</strong>
      </p>
      {from.terms ? <p className="mt-6 whitespace-pre-line border-t pt-3 text-sm text-muted-foreground">{from.terms}</p> : null}
    </article>
  );
}
