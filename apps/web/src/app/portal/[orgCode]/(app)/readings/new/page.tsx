import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { EmptyState, PageTitle } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load } from "@/data/portal/session";
import { t } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { ReadingForm } from "../reading-form";

export const generateMetadata = () => portalTitle("readings.send");

export default function NewReadingPage({ params, searchParams }: PageProps<"/portal/[orgCode]/readings/new">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <NewReading params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function NewReading({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/readings/new">, "params" | "searchParams">) {
  const { orgCode } = await params;
  const query = await searchParams;
  const lang = await getLang();
  const meters = await load(orgCode, (api) => api.portal.readings.meters());
  if (!meters.ok) return <Unavailable lang={lang} title={t(lang, "readings.send")} />;
  const initial = meters.data.find((m) => m.meterId === uuidParam(query.meter))?.meterId ?? "";
  return (
    <>
      <PageTitle lead={t(lang, "readings.lead")}>{t(lang, "readings.send")}</PageTitle>
      {meters.data.length === 0 ? <EmptyState>{t(lang, "readings.noMeters")}</EmptyState> : <ReadingForm orgCode={orgCode} lang={lang} meters={meters.data.map((m) => ({ meterId: m.meterId, accountNumber: m.accountNumber, dialDigits: m.dialDigits, photoRequired: m.photoRequired }))} initialMeter={initial} />}
    </>
  );
}
