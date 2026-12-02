import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listComplaintDesk } from "@/data/portal";
import { COMPLAINT_STATUS_LABELS, COMPLAINT_STATUS_TONES, OVERDUE_LABELS, hoursText } from "@/lib/portal-view";
import { COMPLAINT_STATUSES } from "@flowless/shared-types";

export const metadata = { title: "Complaints" };

// U-01: complaints customers sent from the portal. Overdue ones are also in the exception queue.
export default function ComplaintsPage({ searchParams }: PageProps<"/complaints">) {
  return (
    <>
      <PageHeader
        title="Complaints"
        description="What customers sent from the portal. Open complaints are in the exception queue with the person who has them; one nobody has taken up, or that stays unresolved too long, is marked overdue. Replies to the customer go by SMS."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Desk searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

async function Desk({ searchParams }: { searchParams: PageProps<"/complaints">["searchParams"] }) {
  const params = await searchParams;
  const d = await listComplaintDesk({ status: one(params.status), category: one(params.category), assignee: one(params.assignee), overdue: one(params.overdue), q: one(params.q), sort: one(params.sort) });
  const person = (id: string | null) => (id ? (d.people.find((p) => p.id === id)?.name ?? "A colleague") : null);
  const categoryLabel = (key: string) => d.categories.find((c) => c.key === key)?.label ?? key;
  return (
    <>
      <ListFilters
        search={{ placeholder: "Search reference, customer or account number" }}
        filters={[
          { param: "sort", label: "Newest first", options: [{ value: "oldest", label: "Oldest first" }] },
          { param: "status", label: "Any status", options: COMPLAINT_STATUSES.map((s) => ({ value: s, label: COMPLAINT_STATUS_LABELS[s] })) },
          { param: "category", label: "Any category", options: d.categories.map((c) => ({ value: c.key, label: c.label })) },
          { param: "assignee", label: "Anyone", options: [{ value: "none", label: "Unassigned" }, ...d.people.map((p) => ({ value: p.id, label: p.id === d.myId ? `${p.name} (me)` : p.name }))] },
          { param: "overdue", label: "On time or overdue", options: [{ value: "1", label: "Overdue only" }] },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Reference</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Category</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Assigned to</TableHead>
              <TableHead>{params.sort === "oldest" ? "Age (oldest first)" : "Age (newest first)"}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No complaints match.
                </TableCell>
              </TableRow>
            ) : (
              d.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/complaints/${r.id}`} className="font-medium text-primary hover:underline">
                      {r.reference}
                    </Link>
                  </TableCell>
                  <TableCell>{r.customerName ?? "-"}</TableCell>
                  <TableCell>
                    {r.accountId && d.accountNumbers[r.accountId] ? (
                      <Link href={`/accounts/${encodeURIComponent(d.accountNumbers[r.accountId]!)}`} className="text-primary hover:underline">
                        {d.accountNumbers[r.accountId]}
                      </Link>
                    ) : (
                      "-"
                    )}
                  </TableCell>
                  <TableCell>{categoryLabel(r.category)}</TableCell>
                  <TableCell className="space-x-1 whitespace-nowrap">
                    <Badge variant={COMPLAINT_STATUS_TONES[r.status]}>{COMPLAINT_STATUS_LABELS[r.status]}</Badge>
                    {r.overdue && <Badge variant="destructive">Overdue: {OVERDUE_LABELS[r.overdue].toLowerCase()}</Badge>}
                  </TableCell>
                  <TableCell>{person(r.assigneeUserId) ?? <span className="text-muted-foreground">Team queue</span>}</TableCell>
                  <TableCell className="whitespace-nowrap tabular text-muted-foreground">{hoursText(r.ageHours)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
