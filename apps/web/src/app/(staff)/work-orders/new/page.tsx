import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getSurveyJobPrefill } from "@/data/applications";
import { getMeterCheckPrefill } from "@/data/meter-check";
import { getNewJobForm } from "@/data/work-orders";
import { METER_CHECK_KIND } from "@/lib/meter-check";
import { NewJobForm } from "./new-job-form";

export const metadata = { title: "New job" };

export default function NewJobPage({ searchParams }: PageProps<"/work-orders/new">) {
  return (
    <>
      <PageHeader title="New job" description="Raise a job for a person or crew, or for something you found in the field." />
      <Suspense fallback={<Skeleton className="h-96 max-w-2xl" />}>
        <Form searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (value: string | string[] | undefined) => (typeof value === "string" && UUID.test(value) ? value : undefined);

async function Form({ searchParams }: { searchParams: PageProps<"/work-orders/new">["searchParams"] }) {
  const params = await searchParams;
  const form = await getNewJobForm();
  const kind = form.kinds.find((k) => k.key === params.kind)?.key;
  // An application's "Raise survey job" link: ?kind=connection_survey&asset=<application id>.
  const asset = uuid(params.asset);
  const survey = kind === "connection_survey" && asset ? await getSurveyJobPrefill(asset) : null;
  // A meter check's "Raise job" link: ?kind=inspection_general&meter=<id>&exception=<id>.
  const meter = uuid(params.meter);
  const exception = uuid(params.exception);
  const check = kind === METER_CHECK_KIND && meter && exception ? await getMeterCheckPrefill(meter, exception) : null;
  const initial = survey
    ? { kind: "connection_survey", assetId: asset!, ...survey }
    : check
      ? { ...check, kind: METER_CHECK_KIND, assetId: check.asset?.id ?? null }
      : null;
  // A service point is not a network asset: it joins the picker's list so that it shows as chosen.
  const assets = check?.asset ? [check.asset, ...form.assets] : form.assets;
  return <NewJobForm {...form} assets={assets} initial={initial} />;
}
