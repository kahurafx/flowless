import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, EmptyState, PageTitle, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath } from "@/data/portal/session";
import { day, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { BILL_KIND, BILL_STATUS, hasMore, intParam, uuidParam } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("bills.title");

const PAGE = 25;

export default function BillsPage({ params, searchParams }: PageProps<"/portal/[orgCode]/bills">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Bills params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Bills({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/bills">, "params" | "searchParams">) {
  const { orgCode } = await params;
  const query = await searchParams;
  const lang = await getLang();
  const accountId = uuidParam(query.account);
  const offset = intParam(query.offset, 0);
  const result = await load(orgCode, (api) => api.portal.bills.list({ ...(accountId ? { accountId } : {}), limit: PAGE, offset }));
  if (!result.ok) return <Unavailable lang={lang} title={t(lang, "bills.title")} />;
  const bills = result.data;
  const more = new URLSearchParams({ offset: String(offset + PAGE), ...(accountId ? { account: accountId } : {}) });
  return (
    <>
      <PageTitle>{t(lang, "bills.title")}</PageTitle>
      {bills.length === 0 ? <EmptyState>{t(lang, "bills.empty")}</EmptyState> : null}
      <ul className="flex flex-col gap-3">
        {bills.map((bill) => {
          const status = BILL_STATUS[bill.status];
          return (
            <li key={bill.id} className="rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-sm text-muted-foreground">{t(lang, BILL_KIND[bill.kind] ?? "bills.kind.invoice")}</p>
                  <h2 className="text-lg font-semibold">
                    <a className="inline-flex min-h-11 items-center underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring" href={portalPath(orgCode, `/bills/${bill.id}`)} aria-label={t(lang, "bills.view", { number: bill.number })}>
                      {bill.number}
                    </a>
                  </h2>
                </div>
                <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : bill.status}</StatusPill>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                <div>
                  <dt className="text-sm text-muted-foreground">{t(lang, "bills.issued")}</dt>
                  <dd>{day(bill.issuedOn, lang)}</dd>
                </div>
                <div>
                  <dt className="text-sm text-muted-foreground">{t(lang, "bills.due")}</dt>
                  <dd>{bill.dueOn ? day(bill.dueOn, lang) : "-"}</dd>
                </div>
                <div>
                  <dt className="text-sm text-muted-foreground">{t(lang, "bills.total")}</dt>
                  <dd className="tabular font-medium">{money(bill.total, bill.currency, lang)}</dd>
                </div>
                <div>
                  <dt className="text-sm text-muted-foreground">{t(lang, "bills.outstanding")}</dt>
                  <dd className="tabular font-medium">{money(bill.outstanding, bill.currency, lang)}</dd>
                </div>
              </dl>
            </li>
          );
        })}
      </ul>
      {hasMore(bills.length, PAGE) ? (
        <p className="mt-4">
          <ButtonLink href={`${portalPath(orgCode, "/bills")}?${more.toString()}`}>{t(lang, "bills.more")}</ButtonLink>
        </p>
      ) : null}
    </>
  );
}
