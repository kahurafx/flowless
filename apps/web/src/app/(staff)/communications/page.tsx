import Link from "next/link";
import { Suspense } from "react";
import { MessageStateBadge } from "@/components/communications/badges";
import { ListFilters } from "@/components/list-filters";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listMessageQueue } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { CHANNEL_LABELS, PURPOSE_LABELS, channelOptions, purposeOptions, stateOptions } from "@/lib/communications-view";

export const metadata = { title: "Messages" };

const one = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

// N-01: every message, newest first, with its state; a failed one is retried from its page.
export default function MessagesPage({ searchParams }: PageProps<"/communications">) {
  return (
    <>
      <PageHeader title="Messages" description="Every message the platform sent or tried to send, newest first. A message moves from queued to sent to delivered, or to failed; a failed one is retried as the same message, never as a second copy." />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Queue searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Queue({ searchParams }: { searchParams: PageProps<"/communications">["searchParams"] }) {
  const params = await searchParams;
  const data = await listMessageQueue({ state: one(params.state), channel: one(params.channel), purpose: one(params.purpose), campaign: one(params.campaign) });
  return (
    <>
      <ListFilters
        filters={[
          { param: "state", label: "Any state", options: stateOptions },
          { param: "channel", label: "Any channel", options: channelOptions },
          { param: "purpose", label: "Any purpose", options: purposeOptions },
        ]}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Date</TableHead>
              <TableHead>Purpose</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Customer Name</TableHead>
              <TableHead>To</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Cost</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.messages.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No messages match.
                </TableCell>
              </TableRow>
            ) : (
              data.messages.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="whitespace-nowrap">
                    <Link href={`/communications/${m.id}`} className="font-medium text-primary hover:underline">
                      {formatWhen(m.createdAt, data.locale, data.timeZone)}
                    </Link>
                  </TableCell>
                  <TableCell>{PURPOSE_LABELS[m.purpose]}</TableCell>
                  <TableCell>{CHANNEL_LABELS[m.channel]}</TableCell>
                  <TableCell>Account</TableCell>
                  <TableCell>Customer Name</TableCell>
                  <TableCell className={m.to.staff ? "whitespace-nowrap" : "font-mono text-xs"}>
                    {m.to.href ? (
                      <Link href={m.to.href} className="text-primary hover:underline">
                        {m.to.text}
                      </Link>
                    ) : (
                      m.to.text
                    )}
                  </TableCell>
                  <TableCell>
                    <MessageStateBadge state={m.status} />
                    {m.status === "failed" && m.lastError && <span className="block max-w-64 truncate text-xs text-muted-foreground">{m.lastError}</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    {m.cost !== null && m.currency ? <MoneyText value={{ amountMinor: m.cost, currency: m.currency }} locale={data.locale} /> : <span className="text-muted-foreground">-</span>}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {data.messages.length === 100 && <p className="mt-3 text-sm text-muted-foreground">Showing the newest 100. Narrow the filters to see older ones.</p>}
    </>
  );
}
