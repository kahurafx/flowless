import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PortalPdfLinks } from "@/components/portal/pdf-links";
import { PrintButton } from "@/components/portal/print-button";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, Card, Fact, PageTitle, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalTimeZone } from "@/data/portal/session";
import { moment, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { PAYMENT_STATUS, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("payments.receipt");

export default function PaymentPage({ params }: PageProps<"/portal/[orgCode]/payments/[id]">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Payment params={params} />
    </Suspense>
  );
}

async function Payment({ params }: Pick<PageProps<"/portal/[orgCode]/payments/[id]">, "params">) {
  const { orgCode, id } = await params;
  const lang = await getLang();
  if (!uuidParam(id)) notFound();
  const result = await load(orgCode, (api) => api.portal.payments.get({ id }));
  if (!result.ok) {
    if (result.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "payments.title")} />;
  }
  const timeZone = await portalTimeZone(orgCode);
  const p = result.data;
  const status = PAYMENT_STATUS[p.status];
  return (
    <>
      <PageTitle>{t(lang, "payments.receipt")}</PageTitle>
      <Card aria-label={t(lang, "payments.receipt")}>
        <div className="mb-2">
          <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : p.statusLabel}</StatusPill>
        </div>
        <dl className="divide-y">
          <Fact label={t(lang, "payments.amount")}>
            <span className="tabular">{money(p.amount, p.currency, lang)}</span>
          </Fact>
          <Fact label={t(lang, "payments.date")}>{moment(p.date, lang, timeZone)}</Fact>
          <Fact label={t(lang, "pay.account")}>{p.accountNumber}</Fact>
          <Fact label={t(lang, "payments.channel")}>{p.channel}</Fact>
          <Fact label={t(lang, "payments.reference")}>{p.reference}</Fact>
          <Fact label={t(lang, "payments.receiptNumber")}>{p.receipt ? p.receipt.number : t(lang, "payments.noReceipt")}</Fact>
          {p.receipt ? <Fact label={t(lang, "bills.issued")}>{moment(p.receipt.issuedAt, lang, timeZone)}</Fact> : null}
        </dl>
      </Card>
      <div className="mt-6 flex flex-wrap gap-2">
        <PrintButton label={t(lang, "app.print")} />
        {p.receipt ? <PortalPdfLinks orgCode={orgCode} path={`/payments/${p.id}/pdf`} lang={lang} /> : null}
        <ButtonLink href={portalPath(orgCode, "/payments")}>{t(lang, "app.back")}</ButtonLink>
      </div>
    </>
  );
}
