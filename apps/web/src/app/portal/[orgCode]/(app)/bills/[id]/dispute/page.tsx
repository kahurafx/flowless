import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { EmptyState, FormAlert, PageTitle } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { t } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { ReadingForm } from "../../../readings/reading-form";

export const generateMetadata = () => portalTitle("dispute.title");

export default function DisputePage({ params }: PageProps<"/portal/[orgCode]/bills/[id]/dispute">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Dispute params={params} />
    </Suspense>
  );
}

async function Dispute({ params }: Pick<PageProps<"/portal/[orgCode]/bills/[id]/dispute">, "params">) {
  const { orgCode, id } = await params;
  const lang = await getLang();
  if (!uuidParam(id)) notFound();
  const bill = await load(orgCode, (api) => api.portal.bills.get({ id }));
  if (!bill.ok) {
    if (bill.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "dispute.title")} />;
  }
  if (bill.data.kind !== "invoice" || bill.data.status === "voided") notFound();
  const meters = await load(orgCode, (api) => api.portal.readings.meters());
  if (!meters.ok) return <Unavailable lang={lang} title={t(lang, "dispute.title")} />;
  const options = meters.data.filter((m) => m.accountId === bill.data.accountId).map((m) => ({ meterId: m.meterId, accountNumber: m.accountNumber, dialDigits: m.dialDigits, photoRequired: m.photoRequired }));
  return (
    <>
      <PageTitle lead={t(lang, "dispute.lead")}>{t(lang, "dispute.title")}</PageTitle>
      <div className="mb-4">
        <FormAlert tone="info">{t(lang, "dispute.window")}</FormAlert>
      </div>
      {options.length === 0 ? <EmptyState>{t(lang, "readings.noMeters")}</EmptyState> : <ReadingForm orgCode={orgCode} lang={lang} meters={options} initialMeter="" billId={bill.data.id} />}
    </>
  );
}
