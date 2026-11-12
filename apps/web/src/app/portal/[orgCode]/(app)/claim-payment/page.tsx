import { Suspense } from "react";
import { PageTitle } from "@/components/portal/ui";
import { Unavailable } from "@/components/portal/states";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { t } from "@/lib/portal/i18n";
import { ClaimForm } from "./claim-form";

export const generateMetadata = () => portalTitle("claimpay.title");

export default function ClaimPaymentPage({ params }: PageProps<"/portal/[orgCode]/claim-payment">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Body params={params} />
    </Suspense>
  );
}

async function Body({ params }: Pick<PageProps<"/portal/[orgCode]/claim-payment">, "params">) {
  const { orgCode } = await params;
  const lang = await getLang();
  const me = await load(orgCode, (api) => api.portal.me());
  if (!me.ok) throw new Error("Could not load the portal");
  const probe = await load(orgCode, (api) => api.portal.payments.list({ limit: 1, offset: 0 }));
  if (!probe.ok) return <Unavailable lang={lang} title={t(lang, "claimpay.title")} />;
  const current = me.data.accounts.filter((a) => a.current);
  return (
    <>
      <PageTitle lead={t(lang, "claimpay.lead")}>{t(lang, "claimpay.title")}</PageTitle>
      <ClaimForm orgCode={orgCode} lang={lang} accountNumber={current.length === 1 ? current[0]!.number : ""} />
    </>
  );
}
