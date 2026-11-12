import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { PageTitle } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { t } from "@/lib/portal/i18n";
import { NewComplaintForm } from "../complaint-forms";

export const generateMetadata = () => portalTitle("complaints.new");

export default function NewComplaintPage({ params }: PageProps<"/portal/[orgCode]/complaints/new">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Body params={params} />
    </Suspense>
  );
}

async function Body({ params }: Pick<PageProps<"/portal/[orgCode]/complaints/new">, "params">) {
  const { orgCode } = await params;
  const lang = await getLang();
  const [categories, me] = await Promise.all([load(orgCode, (api) => api.portal.complaints.categories()), load(orgCode, (api) => api.portal.me())]);
  if (!categories.ok || !me.ok) return <Unavailable lang={lang} title={t(lang, "complaints.new")} />;
  const accounts = me.data.accounts.filter((a) => a.current).map((a) => ({ id: a.accountId, number: a.number }));
  return (
    <>
      <PageTitle lead={t(lang, "complaints.lead")}>{t(lang, "complaints.new")}</PageTitle>
      <NewComplaintForm orgCode={orgCode} lang={lang} categories={categories.data} accounts={accounts} />
    </>
  );
}
