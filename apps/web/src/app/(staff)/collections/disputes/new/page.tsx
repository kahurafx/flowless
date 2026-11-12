import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { getNewDisputeForm } from "@/data/collections-money";
import { NewDisputeForm } from "./new-dispute-form";

export const metadata = { title: "Open a dispute" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// D-04: a case about an account's bill or period. `?complaint=` and `?disagreement=` carry the record it comes from.
export default function NewDisputePage({ searchParams }: PageProps<"/collections/disputes/new">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/collections/disputes" />}>
        <ArrowLeftIcon />
        Disputes
      </Button>
      <PageHeader title="Open a dispute" description="Choose the account, then the bill or period in question and say what the customer disputes." />
      <Suspense fallback={<Skeleton className="h-96 max-w-2xl" />}>
        <Form searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Form({ searchParams }: { searchParams: PageProps<"/collections/disputes/new">["searchParams"] }) {
  const params = await searchParams;
  const d = await getNewDisputeForm({ account: one(params.account), complaint: one(params.complaint), disagreement: one(params.disagreement) });
  return (
    <div className="grid max-w-2xl gap-6">
      {(d.complaintId || d.disagreementId) && (
        <p className="rounded-xl border bg-card p-3 text-sm">
          {d.complaintId && (
            <span>
              This case carries on <Link href={`/complaints/${d.complaintId}`} className="text-primary underline">a portal complaint</Link>.{" "}
            </span>
          )}
          {d.disagreementId && (
            <span>
              This case carries on <Link href={`/metering/disagreements/${d.disagreementId}`} className="text-primary underline">a reading disagreement</Link>.
            </span>
          )}
        </p>
      )}
      <form method="get" className="flex flex-wrap items-end gap-2 rounded-xl border bg-card p-4" aria-label="Find the account">
        {d.complaintId && <input type="hidden" name="complaint" value={d.complaintId} />}
        {d.disagreementId && <input type="hidden" name="disagreement" value={d.disagreementId} />}
        <div className="grid gap-1.5">
          <Label htmlFor="account">Account number</Label>
          <Input id="account" name="account" defaultValue={d.account?.number ?? ""} required className="w-56" autoComplete="off" />
        </div>
        <Button type="submit" variant="outline">
          Find account
        </Button>
      </form>
      {d.searched && !d.account && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          No account with that number, or it is outside the areas you can see.
        </p>
      )}
      {d.account && <NewDisputeForm account={d.account} documents={d.documents} billingReadable={d.can.billing} complaintId={d.complaintId ?? ""} disagreementId={d.disagreementId ?? ""} currency={d.currency} locale={d.locale} />}
    </div>
  );
}
