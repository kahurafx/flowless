import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { CampaignStatusBadge } from "@/components/communications/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getCampaignPage } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { CAMPAIGN_KIND_LABELS, unreachedLabel } from "@/lib/communications-view";
import { CancelCampaignButton, RunCampaignButton } from "../campaign-dialogs";
import { ACCOUNT_UNAVAILABLE } from "@/lib/account-label";

export const metadata = { title: "Campaign" };

export default function CampaignRoute({ params, searchParams }: PageProps<"/communications/campaigns/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/communications/campaigns" />}>
        <ArrowLeftIcon />
        Campaigns
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Campaign params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Campaign({ params, searchParams }: { params: PageProps<"/communications/campaigns/[id]">["params"]; searchParams: PageProps<"/communications/campaigns/[id]">["searchParams"] }) {
  const { id } = await params;
  const { page } = await searchParams;
  const offset = Math.max(0, (Number(typeof page === "string" ? page : "1") || 1) - 1) * 100;
  const d = await getCampaignPage(id, offset);
  const c = d.campaign;
  const counts: [string, number][] = [
    ["Expected", d.counts.expected],
    ["Messages made", d.counts.generated],
    ["Queued", d.counts.queued],
    ["Sent", d.counts.sent],
    ["Delivered", d.counts.delivered],
    ["Failed", d.counts.failed],
    ["Without a message on its way", d.counts.unreached],
    ...(d.counts.skippedInvoiceType > 0 ? ([["Skipped: invoice type not messaged", d.counts.skippedInvoiceType]] as [string, number][]) : []),
  ];
  const reasons = Object.entries(d.byReason);
  const pageNo = d.offset / d.limit + 1;
  return (
    <>
      <PageHeader
        eyebrow={CAMPAIGN_KIND_LABELS[c.kind]}
        title={c.name}
        description={
          <span className="mt-1 flex flex-wrap items-center gap-2">
            <CampaignStatusBadge status={c.status} />
            {d.routeName && <span>Route {d.routeName}, {c.audience.kind === "reading_reminder" ? c.audience.cycleDate : ""}</span>}
            <span>Prepared {formatWhen(c.createdAt, d.locale, d.timeZone)}</span>
          </span>
        }
        actions={
          d.can.send &&
          c.status !== "cancelled" && (
            <>
              <RunCampaignButton campaignId={c.id} again={c.status !== "draft"} />
              <CancelCampaignButton campaignId={c.id} />
            </>
          )
        }
      />
      <ul className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7" aria-label="Campaign counts">
        {counts.map(([label, n]) => (
          <li key={label} className="rounded-xl border bg-card p-3">
            <p className="tabular text-2xl font-semibold">{n}</p>
            <p className="text-xs text-muted-foreground">{label}</p>
          </li>
        ))}
      </ul>
      <p className="mb-4 text-sm">
        <Link href={`/communications?campaign=${c.id}`} className="text-primary hover:underline">
          See this campaign&apos;s messages
        </Link>
      </p>
      <section aria-labelledby="unreached">
        <h2 id="unreached" className="mb-1 font-semibold">
          Expected accounts without a message on its way
        </h2>
        <p className="mb-3 text-sm text-muted-foreground">Every account the campaign expected that has no message, or whose message failed or is held, with the reason. This is worked out afresh each time the page loads.</p>
        {reasons.length > 0 && (
          <ul className="mb-3 flex flex-wrap gap-2" aria-label="Reasons">
            {reasons.map(([reason, n]) => (
              <li key={reason}>
                <Badge variant="secondary">
                  {unreachedLabel(reason)} {n}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Account</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.unreached.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                    Every expected account has a message on its way, or its invoice type is switched off for bill messages (see the skipped count).
                  </TableCell>
                </TableRow>
              ) : (
                d.unreached.map((u) => (
                  <TableRow key={`${u.accountId}:${u.label}`}>
                    <TableCell>
                      {u.accountNumber ? (
                        <Link href={`/accounts/${encodeURIComponent(u.accountNumber)}`} className="text-primary hover:underline">
                          {u.accountNumber}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">{ACCOUNT_UNAVAILABLE}</span>
                      )}
                    </TableCell>
                    <TableCell>{u.customerName ?? ""}</TableCell>
                    <TableCell>
                      {u.messageId ? (
                        <Link href={`/communications/${u.messageId}`} className="hover:underline">
                          <Badge variant={u.reason === "failed" ? "destructive" : "warning"}>{unreachedLabel(u.reason)}</Badge>
                        </Link>
                      ) : (
                        <Badge variant="warning">{unreachedLabel(u.reason)}</Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-96 text-muted-foreground">{u.detail}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
        {(pageNo > 1 || d.counts.unreached > d.offset + d.limit) && (
          <div className="mt-4 flex gap-2">
            {pageNo > 1 && (
              <Button variant="outline" render={<Link href={`?page=${pageNo - 1}`} />}>
                Previous
              </Button>
            )}
            {d.counts.unreached > d.offset + d.limit && (
              <Button variant="outline" render={<Link href={`?page=${pageNo + 1}`} />}>
                Next
              </Button>
            )}
          </div>
        )}
      </section>
    </>
  );
}
