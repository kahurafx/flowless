import { CreditCardIcon, FileTextIcon, GaugeIcon, MessageSquareWarningIcon, SearchIcon } from "lucide-react";
import { Suspense } from "react";
import { Card, ButtonLink, EmptyState, FormAlert, PageTitle, SectionHeading, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath } from "@/data/portal/session";
import { day, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";

export const generateMetadata = () => portalTitle("home.title");

export default function HomePage({ params }: PageProps<"/portal/[orgCode]">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Home params={params} />
    </Suspense>
  );
}

const AGEING = [
  ["0-30", "home.ageing.current"],
  ["31-60", "home.ageing.d31"],
  ["61-90", "home.ageing.d61"],
  ["90+", "home.ageing.d90"],
] as const;

async function Home({ params }: { params: PageProps<"/portal/[orgCode]">["params"] }) {
  const { orgCode } = await params;
  const lang = await getLang();
  const me = await load(orgCode, (api) => api.portal.me());
  if (!me.ok) throw new Error("Could not load the portal");
  // Billing may not be licensed: the accounts still show, without figures.
  const positions = await load(orgCode, (api) => api.portal.accounts.balance());
  const byAccount = new Map(positions.ok ? positions.data.map((p) => [p.accountId, p]) : []);
  const accounts = me.data.accounts;
  const name = me.data.customers[0]?.name;

  return (
    <>
      <PageTitle lead={name ? `${t(lang, "home.hello")}, ${name}` : t(lang, "home.hello")}>{t(lang, "home.title")}</PageTitle>
      {accounts.length === 0 ? <EmptyState>{t(lang, "home.noAccounts")}</EmptyState> : null}
      <div className="flex flex-col gap-4">
        {accounts.map((account) => {
          const position = byAccount.get(account.accountId);
          const headingId = `acct-${account.accountId}`;
          return (
            <Card key={account.accountId} aria-labelledby={headingId}>
              <h2 id={headingId} className="text-lg font-semibold">
                {t(lang, "home.account", { number: account.number })}
              </h2>
              {!account.current ? <p className="mt-1 text-sm text-muted-foreground">{t(lang, "home.former")}</p> : null}
              {position ? (
                <>
                  <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <dt className="text-sm text-muted-foreground">{t(lang, "home.balance")}</dt>
                      <dd className="tabular text-2xl font-semibold">{money(position.balance, position.currency, lang)}</dd>
                      {position.balance < 0n ? (
                        <dd>
                          <StatusPill tone="good">{t(lang, "home.creditNote")}</StatusPill>
                        </dd>
                      ) : null}
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">{t(lang, "home.dueNow")}</dt>
                      <dd className="tabular text-2xl font-semibold">{money(position.dueNow, position.currency, lang)}</dd>
                      {position.dueNow > 0n ? (
                        <dd>
                          <StatusPill tone="warn">{t(lang, "bills.status.overdue")}</StatusPill>
                        </dd>
                      ) : null}
                    </div>
                  </dl>
                  <p className="mt-1 text-sm text-muted-foreground">{day(position.asOf, lang)}</p>
                  <h3 className="mb-1 mt-4 text-base font-semibold">{t(lang, "home.ageing")}</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-base sm:grid-cols-4">
                    {AGEING.map(([bucket, key]) => (
                      <div key={bucket}>
                        <dt className="text-sm text-muted-foreground">{t(lang, key)}</dt>
                        <dd className="tabular font-medium">{money(position.ageing[bucket], position.currency, lang)}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              ) : (
                <div className="mt-3">
                  <FormAlert tone="info">{t(lang, "home.billsNote")}</FormAlert>
                </div>
              )}
              {account.current ? (
                <div className="mt-4 flex flex-wrap gap-2">
                  <ButtonLink variant="primary" href={`${portalPath(orgCode, "/pay")}?account=${account.accountId}`}>
                    {t(lang, "home.pay")}
                  </ButtonLink>
                  <ButtonLink href={`${portalPath(orgCode, "/bills")}?account=${account.accountId}`}>{t(lang, "home.bills")}</ButtonLink>
                </div>
              ) : null}
            </Card>
          );
        })}
      </div>

      <section aria-labelledby="quick" className="mt-8">
        <SectionHeading id="quick">{t(lang, "home.quick")}</SectionHeading>
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {[
            ["/pay", CreditCardIcon, "home.pay"],
            ["/bills", FileTextIcon, "home.bills"],
            ["/readings/new", GaugeIcon, "home.reading"],
            ["/complaints/new", MessageSquareWarningIcon, "home.complain"],
            ["/claim-payment", SearchIcon, "home.claim"],
          ].map(([href, Icon, key]) => {
            const Glyph = Icon as typeof CreditCardIcon;
            return (
              <li key={key as string}>
                <ButtonLink href={portalPath(orgCode, href as string)} className="w-full justify-start">
                  <Glyph aria-hidden className="size-5 shrink-0" />
                  {t(lang, key as "home.pay")}
                </ButtonLink>
              </li>
            );
          })}
        </ul>
      </section>
    </>
  );
}
