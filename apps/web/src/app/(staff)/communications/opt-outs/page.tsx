import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listOptOuts } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { AddOptOutDialog, LiftOptOutButton } from "./opt-out-actions";

export const metadata = { title: "Opt-outs" };

// N-01: a number that opted out is never sent to. Lifting records the date; nothing is deleted.
export default function OptOutsPage({ searchParams }: PageProps<"/communications/opt-outs">) {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <OptOuts searchParams={searchParams} />
    </Suspense>
  );
}

async function OptOuts({ searchParams }: { searchParams: PageProps<"/communications/opt-outs">["searchParams"] }) {
  const params = await searchParams;
  const d = await listOptOuts(params.show !== "all");
  return (
    <>
      <PageHeader
        title="Opt-outs"
        description="Numbers that asked not to be messaged, by replying with a stop word or through staff. Messages to them are not sent. Lifting an opt-out keeps its record."
        actions={d.can.send && <AddOptOutDialog />}
      />
      <p className="mb-3 flex gap-3 text-sm">
        <Link href="/communications/opt-outs" className={d.active ? "font-medium" : "text-primary hover:underline"}>
          Active
        </Link>
        <Link href="/communications/opt-outs?show=all" className={!d.active ? "font-medium" : "text-primary hover:underline"}>
          Including lifted
        </Link>
      </p>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Number</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Since</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.optOuts.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No opt-outs.
                </TableCell>
              </TableRow>
            ) : (
              d.optOuts.map((o) => (
                <TableRow key={o.id}>
                  <TableCell className="font-mono text-xs">{o.address}</TableCell>
                  <TableCell>{o.channel.toUpperCase()}</TableCell>
                  <TableCell className="text-muted-foreground">{o.reason}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(o.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell className="text-right">
                    {o.liftedAt ? <Badge variant="outline">Lifted {formatWhen(o.liftedAt, d.locale, d.timeZone)}</Badge> : d.can.send && o.channel === "sms" && <LiftOptOutButton address={o.address} />}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
