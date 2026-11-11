import Link from "next/link";
import { Suspense } from "react";
import { CampaignStatusBadge } from "@/components/communications/badges";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listCampaigns } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { CAMPAIGN_KIND_LABELS } from "@/lib/communications-view";
import { CreateCampaignDialog } from "./campaign-dialogs";

export const metadata = { title: "Campaigns" };

// N-03: a campaign is a run of one notice over an expected set of accounts; running it again never sends twice.
export default function CampaignsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Campaigns />
    </Suspense>
  );
}

async function Campaigns() {
  const d = await listCampaigns();
  return (
    <>
      <PageHeader
        title="Campaigns"
        description="A campaign sends one notice to every account expected to get it: the bill message for a billing cycle, or the reading reminder for a route. Running it again, or twice at once, sends nothing twice. Every expected account without a message is listed with the reason."
        actions={d.can.send && (d.options.billing || d.options.metering) && <CreateCampaignDialog options={d.options} />}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Name</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead className="text-right">Expected</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.campaigns.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No campaigns yet.
                </TableCell>
              </TableRow>
            ) : (
              d.campaigns.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>
                    <Link href={`/communications/campaigns/${c.id}`} className="font-medium text-primary hover:underline">
                      {c.name}
                    </Link>
                  </TableCell>
                  <TableCell>{CAMPAIGN_KIND_LABELS[c.kind]}</TableCell>
                  <TableCell className="tabular text-right">{c.expected}</TableCell>
                  <TableCell>
                    <CampaignStatusBadge status={c.status} />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(c.createdAt, d.locale, d.timeZone)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
