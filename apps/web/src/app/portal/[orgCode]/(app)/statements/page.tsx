import { Suspense } from "react";
import { PortalPdfLinks } from "@/components/portal/pdf-links";
import { TableFrame, Unavailable } from "@/components/portal/states";
import { Button, EmptyState, FormAlert, PageTitle, SelectField, TextField } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { day, money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { dateInputValue, statementRange } from "@/lib/statement-range";

export const generateMetadata = () => portalTitle("statements.title");

export default function StatementsPage({ params, searchParams }: PageProps<"/portal/[orgCode]/statements">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Statements params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Statements({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/statements">, "params" | "searchParams">) {
  const { orgCode } = await params;
  const query = await searchParams;
  const lang = await getLang();
  const me = await load(orgCode, (api) => api.portal.me());
  if (!me.ok) throw new Error("Could not load the portal");
  const accounts = me.data.accounts;
  const accountId = accounts.find((a) => a.accountId === uuidParam(query.account))?.accountId ?? accounts[0]?.accountId;
  const { from, to, problem } = statementRange(query.from, query.to);

  let body = null;
  if (accountId && !problem) {
    const result = await load(orgCode, (api) => api.portal.bills.statement({ accountId, ...(from ? { from } : {}), ...(to ? { to } : {}) }));
    if (!result.ok) return <Unavailable lang={lang} title={t(lang, "statements.title")} />;
    const s = result.data;
    const pdfQuery = new URLSearchParams({ account: accountId, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    body = (
      <section aria-labelledby="stmt" className="mt-6">
        <h2 id="stmt" className="mb-2 text-lg font-semibold">
          {t(lang, "statements.caption", { number: s.accountNumber })}
        </h2>
        <dl className="mb-3 grid grid-cols-2 gap-3">
          <div>
            <dt className="text-sm text-muted-foreground">{t(lang, "statements.opening")}</dt>
            <dd className="tabular text-lg font-semibold">{s.openingBalance === null ? "-" : money(s.openingBalance, s.currency, lang)}</dd>
          </div>
          <div>
            <dt className="text-sm text-muted-foreground">{t(lang, "statements.closing")}</dt>
            <dd className="tabular text-lg font-semibold">{s.closingBalance === null ? "-" : money(s.closingBalance, s.currency, lang)}</dd>
          </div>
        </dl>
        <div className="mb-3 flex flex-wrap gap-2 empty:hidden">
          <PortalPdfLinks orgCode={orgCode} path={`/statements/pdf?${pdfQuery}`} lang={lang} />
        </div>
        {s.truncated ? <p className="mb-3 text-base">{t(lang, "pdf.truncated")}</p> : null}
        {s.items.length === 0 ? (
          <EmptyState>{t(lang, "statements.empty")}</EmptyState>
        ) : (
          <TableFrame label={t(lang, "statements.caption", { number: s.accountNumber })}>
            <table className="w-full text-left text-base">
              <thead>
                <tr className="border-b text-sm text-muted-foreground">
                  <th scope="col" className="px-3 py-2 font-medium">{t(lang, "statements.date")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t(lang, "statements.what")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t(lang, "statements.amount")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t(lang, "statements.running")}</th>
                </tr>
              </thead>
              <tbody>
                {s.items.map((row, index) => (
                  <tr key={`${row.date}-${row.documentId ?? index}-${index}`} className="border-b last:border-0">
                    <td className="whitespace-nowrap px-3 py-2">{day(row.date, lang)}</td>
                    <th scope="row" className="px-3 py-2 font-normal">{row.label}</th>
                    <td className="tabular whitespace-nowrap px-3 py-2 text-right">{money(row.amount, s.currency, lang)}</td>
                    <td className="tabular whitespace-nowrap px-3 py-2 text-right font-medium">{money(row.runningBalance, s.currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableFrame>
        )}
      </section>
    );
  }

  return (
    <>
      <PageTitle>{t(lang, "statements.title")}</PageTitle>
      <form method="get" className="flex flex-col gap-4" noValidate>
        {accounts.length > 1 ? (
          <SelectField id="account" name="account" label={t(lang, "statements.account")} defaultValue={accountId}>
            {accounts.map((a) => (
              <option key={a.accountId} value={a.accountId}>
                {a.number}
              </option>
            ))}
          </SelectField>
        ) : null}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TextField id="from" name="from" type="date" label={t(lang, "statements.from")} defaultValue={dateInputValue(query.from)} />
          <TextField id="to" name="to" type="date" label={t(lang, "statements.to")} defaultValue={dateInputValue(query.to)} aria-invalid={problem ? true : undefined} />
        </div>
        <div>
          <Button type="submit">{t(lang, "statements.show")}</Button>
        </div>
      </form>
      {problem ? <div className="mt-4"><FormAlert>{t(lang, problem === "order" ? "statements.badRange" : "statements.badDate")}</FormAlert></div> : null}
      {accounts.length === 0 ? <EmptyState>{t(lang, "home.noAccounts")}</EmptyState> : null}
      {body}
    </>
  );
}
