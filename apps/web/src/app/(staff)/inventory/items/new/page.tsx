import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getItemFormOptions } from "@/data/inventory";
import { notFound } from "next/navigation";
import { ItemEditor } from "../../item-form";

export const metadata = { title: "New inventory item" };

export default function NewItemPage() {
  return (
    <>
      <PageHeader title="New item" description="The code, kind, how it is counted and the unit cannot be changed once the item exists, so a quantity always means what it meant." />
      <Suspense fallback={<Skeleton className="h-96 max-w-3xl" />}>
        <Form />
      </Suspense>
    </>
  );
}

async function Form() {
  const d = await getItemFormOptions();
  if (!d.can.manage) notFound();
  return <ItemEditor mode="create" owners={d.owners} currency={d.currency} canManage={d.can.manage} />;
}
