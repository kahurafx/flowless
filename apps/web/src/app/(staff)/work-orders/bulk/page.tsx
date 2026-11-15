import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getBulkForm } from "@/data/work-orders";
import { BulkJobForm } from "./bulk-job-form";

export const metadata = { title: "Bulk job" };

// W-01, W-02: a capture sweep of one DMA, split between field staff.
export default function BulkJobPage() {
  return (
    <>
      <PageHeader title="Bulk job" description="Send field staff to capture a whole DMA: one part for each person, under one parent job you finish when they are done." />
      <Suspense fallback={<Skeleton className="h-96 max-w-2xl" />}>
        <Form />
      </Suspense>
    </>
  );
}

async function Form() {
  return <BulkJobForm {...await getBulkForm()} />;
}
