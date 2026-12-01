import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, EmptyState, PageTitle, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalTimeZone } from "@/data/portal/session";
import { moment, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { PAYMENT_STATUS, hasMore, intParam, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("payments.title");

const PAGE = 25;

export default function PaymentsPage({ params, searchParams }: PageProps<"/portal/[orgCode]/payments">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Payments params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Payments({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/payments">, "params" | "searchParams">) {
  const { orgCode } = await params;
  const query = await searchParams;
  const lang = await getLang();
  const accountId = uuidParam(query.account);
  const offset = intParam(query.offset, 0);
  const result = await load(orgCode, (api) => api.portal.payments.list({ ...(accountId ? { accountId } : {}), limit: PAGE, offset }));
  if (!result.ok) return <Unavailable lang={lang} title={t(lang, "payments.title")} />;
  const timeZone = await portalTimeZone(orgCode);
  const payments = result.data;
  const more = new URLSearchParams({ offset: String(offset + PAGE), ...(accountId ? { account: accountId } : {}) });
  return (
    <>
      <PageTitle>{t(lang, "payments.title")}</PageTitle>
      {payments.length === 0 ? <EmptyState>{t(lang, "payments.empty")}</EmptyState> : null}
      <ul className="flex flex-col gap-3">
        {payments.map((p) => {
          const status = PAYMENT_STATUS[p.status];
          return (
            <li key={p.id} className="rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="tabular text-xl font-semibold">{money(p.amount, p.currency, lang)}</p>
                  <p className="text-sm text-muted-foreground">
                    {moment(p.date, lang, timeZone)} · {t(lang, "home.account", { number: p.accountNumber })}
                  </p>
                </div>
                <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : p.statusLabel}</StatusPill>
              </div>
              <p className="mt-2 flex flex-wrap items-center gap-x-3 text-base">
                <span>
                  {t(lang, "payments.reference")}: <span className="font-medium">{p.reference}</span>
                </span>
                <a
                  className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  href={portalPath(orgCode, `/payments/${p.id}`)}
                  aria-label={`${p.receiptNumber ? t(lang, "payments.receipt") : t(lang, "payments.open")}: ${p.reference}`}
                >
                  {p.receiptNumber ? t(lang, "payments.receipt") : t(lang, "payments.open")}
                </a>
              </p>
            </li>
          );
        })}
      </ul>
      {hasMore(payments.length, PAGE) ? (
        <p className="mt-4">
          <ButtonLink href={`${portalPath(orgCode, "/payments")}?${more.toString()}`}>{t(lang, "payments.more")}</ButtonLink>
        </p>
      ) : null}
    </>
  );
}
