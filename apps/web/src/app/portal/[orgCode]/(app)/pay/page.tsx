import { Suspense } from "react";
import { EmptyState, PageTitle } from "@/components/portal/ui";
import { Unavailable } from "@/components/portal/states";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { t } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { PayForm } from "./pay-form";

export const generateMetadata = () => portalTitle("pay.title");

export default function PayPage({ params, searchParams }: PageProps<"/portal/[orgCode]/pay">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Pay params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Pay({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/pay">, "params" | "searchParams">) {
  const { orgCode } = await params;
  const query = await searchParams;
  const lang = await getLang();
  const me = await load(orgCode, (api) => api.portal.me());
  if (!me.ok) throw new Error("Could not load the portal");
  // Paying needs Payments; the amount's currency comes from the account position when Billing is licensed.
  const probe = await load(orgCode, (api) => api.portal.payments.list({ limit: 1, offset: 0 }));
  if (!probe.ok) return <Unavailable lang={lang} title={t(lang, "pay.title")} />;
  const positions = await load(orgCode, (api) => api.portal.accounts.balance());
  const currency = (positions.ok && positions.data[0]?.currency) || "KES";
  const accounts = me.data.accounts.filter((a) => a.current).map((a) => ({ id: a.accountId, number: a.number }));
  const initial = accounts.find((a) => a.id === uuidParam(query.account))?.id ?? accounts[0]?.id ?? "";
  return (
    <>
      <PageTitle lead={t(lang, "pay.lead")}>{t(lang, "pay.title")}</PageTitle>
      {accounts.length === 0 ? <EmptyState>{t(lang, "pay.noAccount")}</EmptyState> : <PayForm orgCode={orgCode} lang={lang} accounts={accounts} currency={currency} phone={me.data.identity.phone} initialAccount={initial} />}
    </>
  );
}
