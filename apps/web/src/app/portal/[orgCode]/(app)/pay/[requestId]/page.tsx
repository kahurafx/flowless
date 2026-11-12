import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AutoRefresh } from "@/components/portal/auto-refresh";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, Card, Fact, PageTitle, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { connection } from "next/server";
import { getLang, load, portalPath } from "@/data/portal/session";
import { money } from "@/lib/portal/format";
import { t, type Key } from "@/lib/portal/i18n";
import { PAYMENT_STATUS, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("pay.status.title");

export default function PayStatusPage({ params }: PageProps<"/portal/[orgCode]/pay/[requestId]">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <PayStatus params={params} />
    </Suspense>
  );
}

const STATE_TEXT: Record<string, Key> = { in_progress: "pay.status.in_progress", received: "pay.status.received", failed: "pay.status.failed", reversed: "pay.status.reversed" };

async function PayStatus({ params }: Pick<PageProps<"/portal/[orgCode]/pay/[requestId]">, "params">) {
  await connection();
  const { orgCode, requestId } = await params;
  const lang = await getLang();
  if (!uuidParam(requestId)) notFound();
  const result = await load(orgCode, (api) => api.portal.pay.status({ requestId }));
  if (!result.ok) {
    if (result.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "pay.title")} />;
  }
  const { payment } = result.data;
  const status = PAYMENT_STATUS[payment.status];
  const waiting = payment.status === "in_progress";
  return (
    <>
      <PageTitle>{t(lang, "pay.status.title")}</PageTitle>
      <AutoRefresh active={waiting} />
      <Card aria-label={t(lang, "pay.status.live")}>
        {/* The one live region: its text changes when the state does, so it is announced once. */}
        <div role="status" aria-live="polite" className="flex flex-col gap-3">
          <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : payment.statusLabel}</StatusPill>
          <p className="text-lg">{t(lang, STATE_TEXT[payment.status] ?? "pay.status.in_progress")}</p>
        </div>
        <dl className="mt-3 divide-y">
          <Fact label={t(lang, "payments.amount")}>
            <span className="tabular">{money(payment.amount, payment.currency, lang)}</span>
          </Fact>
          <Fact label={t(lang, "pay.account")}>{payment.accountNumber}</Fact>
          {payment.receiptNumber ? <Fact label={t(lang, "payments.receiptNumber")}>{payment.receiptNumber}</Fact> : null}
        </dl>
      </Card>
      <div className="mt-6 flex flex-wrap gap-2">
        {waiting ? <ButtonLink href={portalPath(orgCode, `/pay/${requestId}`)}>{t(lang, "pay.status.refresh")}</ButtonLink> : null}
        {payment.status === "failed" || payment.status === "reversed" ? (
          <ButtonLink variant="primary" href={portalPath(orgCode, "/pay")}>
            {t(lang, "pay.status.again")}
          </ButtonLink>
        ) : null}
        <ButtonLink href={portalPath(orgCode, "/payments")}>{t(lang, "nav.payments")}</ButtonLink>
      </div>
    </>
  );
}
