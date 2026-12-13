// src/app/portal/[orgCode]/(app)/page.tsx
import {CreditCardIcon, FileTextIcon, GaugeIcon, MessageSquareWarningIcon, SearchIcon} from "lucide-react";
import Link from "next/link";
import {Suspense} from "react";
import {ButtonLink, EmptyState, FormAlert, PageTitle, StatusPill, tile} from "@/components/portal/ui";
import {portalTitle} from "@/data/portal/meta";
import {getLang, load, portalPath} from "@/data/portal/session";
import {day, money} from "@/lib/portal/format";
import {t} from "@/lib/portal/i18n";
import {cn} from "@/lib/utils";

export const generateMetadata = () => portalTitle("home.title");

export default function HomePage({params}: PageProps<"/portal/[orgCode]">) {
    return (
        <Suspense fallback={<p role="status">…</p>}>
            <Home params={params}/>
        </Suspense>
    );
}

const AGEING = [
    ["0-30", "home.ageing.current"],
    ["31-60", "home.ageing.d31"],
    ["61-90", "home.ageing.d61"],
    ["90+", "home.ageing.d90"],
] as const;

const ON_BRAND = "focus-visible:ring-[var(--portal-brand-text)] focus-visible:ring-offset-[var(--portal-brand)]";

async function Home({params}: { params: PageProps<"/portal/[orgCode]">["params"] }) {
    const {orgCode} = await params;
    const lang = await getLang();
    const me = await load(orgCode, (api) => api.portal.me());
    if (!me.ok) throw new Error("Could not load the portal");
    // Billing may not be licensed: the accounts still show, without figures.
    const positions = await load(orgCode, (api) => api.portal.accounts.balance());
    const byAccount = new Map(positions.ok ? positions.data.map((p) => [p.accountId, p]) : []);
    const accounts = me.data.accounts;
    const name = me.data.customers[0]?.name;

    // Pay and bills already sit on current accounts. Claim payment isn't in the menu, so it stays.
    const actions = (
        [
            ["/pay", CreditCardIcon, "home.pay"],
            ["/bills", FileTextIcon, "home.bills"],
            ["/readings/new", GaugeIcon, "home.reading"],
            ["/complaints/new", MessageSquareWarningIcon, "home.complain"],
            ["/claim-payment", SearchIcon, "home.claim"],
        ] as const
    ).slice(accounts.some((a) => a.current) ? 2 : 0);

    return (
        <>
            <PageTitle
                lead={name ? `${t(lang, "home.hello")}, ${name}` : t(lang, "home.hello")}>{t(lang, "home.title")}</PageTitle>
            {accounts.length === 0 ? <EmptyState>{t(lang, "home.noAccounts")}</EmptyState> : null}

            <div className="flex flex-col gap-8">
                {accounts.map((account) => {
                    const position = byAccount.get(account.accountId);
                    const headingId = `acct-${account.accountId}`;
                    const pay = `${portalPath(orgCode, "/pay")}?account=${account.accountId}`;
                    const bills = `${portalPath(orgCode, "/bills")}?account=${account.accountId}`;
                    // Bar lengths are each bucket's share of everything aged; the figures carry the meaning.
                    const aged = position ? AGEING.reduce((sum, [b]) => sum + Math.max(0, Number(position.ageing[b])), 0) : 0;

                    return (
                        <section key={account.accountId} aria-labelledby={headingId}>
                            <h2 id={headingId} className="mb-3 text-lg font-semibold">
                                {t(lang, "home.account", {number: account.number})}
                            </h2>
                            {!account.current ?
                                <p className="mb-3 text-sm text-muted-foreground">{t(lang, "home.former")}</p> : null}

                            {position ? (
                                <div className="grid gap-4 md:grid-cols-6">
                                    <div
                                        className={cn(tile, "min-w-0 break-words bg-[var(--portal-brand)] text-[var(--portal-brand-text)] md:col-span-4 md:p-7")}>
                                        <p className="text-sm">{t(lang, "home.dueNow")}</p>
                                        <p className="tabular text-3xl font-semibold tracking-tight sm:text-4xl lg:text-5xl">{money(position.dueNow, position.currency, lang)}</p>
                                        {position.dueNow > 0n ? (
                                            <div className="mt-2">
                        <span className="inline-block rounded-full bg-card">
                          <StatusPill tone="warn">{t(lang, "bills.status.overdue")}</StatusPill>
                        </span>
                                            </div>
                                        ) : null}
                                        {account.current ? (
                                            <div className="mt-6 flex flex-wrap gap-2">
                                                <ButtonLink href={pay}
                                                            className={cn("bg-[var(--portal-brand-text)] text-[var(--portal-brand)] hover:bg-[var(--portal-brand-text)] hover:opacity-90", ON_BRAND)}>
                                                    {t(lang, "home.pay")}
                                                </ButtonLink>
                                                <ButtonLink href={bills} variant="quiet"
                                                            className={cn("text-[var(--portal-brand-text)]", ON_BRAND)}>
                                                    {t(lang, "home.bills")}
                                                </ButtonLink>
                                            </div>
                                        ) : null}
                                    </div>

                                    <div
                                        className={cn(tile, "flex min-w-0 flex-col justify-between gap-4 break-words md:col-span-2")}>
                                        <div>
                                            <p className="text-sm text-muted-foreground">{t(lang, "home.balance")}</p>
                                            <p className="tabular text-2xl font-semibold">{money(position.balance, position.currency, lang)}</p>
                                            {position.balance < 0n ? <StatusPill
                                                tone="good">{t(lang, "home.creditNote")}</StatusPill> : null}
                                        </div>
                                        <p className="text-sm text-muted-foreground">{day(position.asOf, lang)}</p>
                                    </div>

                                    <div className={cn(tile, "md:col-span-6")}>
                                        <h3 className="mb-3 text-base font-semibold">{t(lang, "home.ageing")}</h3>
                                        <dl className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2 md:grid-cols-4">
                                            {AGEING.map(([bucket, key]) => (
                                                <div key={bucket} className="rounded-2xl bg-muted p-3">
                                                    <dt className="text-sm text-muted-foreground">{t(lang, key)}</dt>
                                                    <dd className="tabular font-semibold">{money(position.ageing[bucket], position.currency, lang)}</dd>
                                                    <dd aria-hidden className="mt-2 h-1.5 rounded-full bg-card">
                                                        <div className="h-full rounded-full bg-foreground/60"
                                                             style={{width: `${aged ? (Math.max(0, Number(position.ageing[bucket])) / aged) * 100 : 0}%`}}/>
                                                    </dd>
                                                </div>
                                            ))}
                                        </dl>
                                    </div>
                                </div>
                            ) : (
                                <div className={tile}>
                                    <FormAlert tone="info">{t(lang, "home.billsNote")}</FormAlert>
                                    {account.current ? (
                                        <div className="mt-4 flex flex-wrap gap-2">
                                            <ButtonLink variant="primary" href={pay}>
                                                {t(lang, "home.pay")}
                                            </ButtonLink>
                                            <ButtonLink href={bills}>{t(lang, "home.bills")}</ButtonLink>
                                        </div>
                                    ) : null}
                                </div>
                            )}
                        </section>
                    );
                })}
            </div>

            <section aria-labelledby="quick" className="mt-8">
                <h2 id="quick" className="mb-3 text-lg font-semibold">
                    {t(lang, "home.quick")}
                </h2>
                <ul className="grid gap-4 sm:grid-cols-3">
                    {actions.map(([href, Glyph, key]) => (
                        <li key={key}>
                            <Link
                                href={portalPath(orgCode, href)}
                                className={cn(tile, "flex h-full flex-col gap-6 font-medium outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring")}
                            >
                                <span className="flex size-10 items-center justify-center rounded-2xl bg-[var(--portal-brand)] text-[var(--portal-brand-text)]">
                                  <Glyph aria-hidden className="size-5"/>
                                </span>
                                {t(lang, key)}
                            </Link>
                        </li>
                    ))}
                </ul>
            </section>
        </>
    );
}