import { Suspense } from "react";
import { BillLines } from "@/components/portal/bill-lines";
import { PortalPdfLinks } from "@/components/portal/pdf-links";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, Card, Fact, PageTitle, SectionHeading, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath } from "@/data/portal/session";
import { notFound } from "next/navigation";
import { day, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { BILL_KIND, BILL_STATUS, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("bills.title");

export default function BillPage({ params }: PageProps<"/portal/[orgCode]/bills/[id]">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Bill params={params} />
    </Suspense>
  );
}

async function Bill({ params }: Pick<PageProps<"/portal/[orgCode]/bills/[id]">, "params">) {
  const { orgCode, id } = await params;
  const lang = await getLang();
  if (!uuidParam(id)) notFound();
  const result = await load(orgCode, (api) => api.portal.bills.get({ id }));
  if (!result.ok) {
    if (result.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "bills.title")} />;
  }
  const bill = result.data;
  const status = BILL_STATUS[bill.status];
  const canDispute = bill.kind === "invoice" && bill.status !== "voided";
  return (
    <>
      <PageTitle>
        {t(lang, BILL_KIND[bill.kind] ?? "bills.kind.invoice")} {bill.number}
      </PageTitle>
      <Card aria-label={t(lang, "bills.title")}>
        <div className="mb-2">
          <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : bill.status}</StatusPill>
        </div>
        <dl className="divide-y">
          <Fact label={t(lang, "bills.issued")}>{day(bill.issuedOn, lang)}</Fact>
          <Fact label={t(lang, "bills.due")}>{bill.dueOn ? day(bill.dueOn, lang) : "-"}</Fact>
          {bill.periodFrom ? (
            <Fact label={t(lang, "bills.period")}>
              {day(bill.periodFrom, lang)} - {day(bill.periodTo, lang)}
            </Fact>
          ) : null}
          {bill.relatedNumber ? <Fact label={t(lang, "bills.related", { number: bill.relatedNumber })}>{""}</Fact> : null}
          <Fact label={t(lang, "bills.total")}>
            <span className="tabular">{money(bill.total, bill.currency, lang)}</span>
          </Fact>
          <Fact label={t(lang, "bills.outstanding")}>
            <span className="tabular">{money(bill.outstanding, bill.currency, lang)}</span>
          </Fact>
        </dl>
      </Card>
      <section className="mt-6" aria-labelledby="lines">
        <SectionHeading id="lines">{t(lang, "bills.lines")}</SectionHeading>
        <BillLines lang={lang} currency={bill.currency} lines={bill.lines} />
      </section>
      <div className="mt-6 flex flex-wrap gap-2">
        {bill.outstanding > 0n ? (
          <ButtonLink variant="primary" href={`${portalPath(orgCode, "/pay")}?account=${bill.accountId}`}>
            {t(lang, "nav.pay")}
          </ButtonLink>
        ) : null}
        <PortalPdfLinks orgCode={orgCode} path={`/bills/${bill.id}/pdf`} lang={lang} />
        <ButtonLink href={portalPath(orgCode, `/bills/${bill.id}/print`)}>{t(lang, "bills.printable")}</ButtonLink>
        {canDispute ? <ButtonLink href={portalPath(orgCode, `/bills/${bill.id}/dispute`)}>{t(lang, "bills.dispute")}</ButtonLink> : null}
      </div>
    </>
  );
}
