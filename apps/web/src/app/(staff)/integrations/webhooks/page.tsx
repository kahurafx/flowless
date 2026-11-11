import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getWebhooks } from "@/data/integrations";
import { WEBHOOK_STATUS_TONES } from "@/lib/payments-view";
import { CreateWebhookDialog } from "./webhook-dialogs";

export const metadata = { title: "Webhooks" };

// K-11: signed events sent to a URL, from the outbox, with retries. A delivery that keeps failing pauses the endpoint and raises an exception.
export default function WebhooksPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Webhooks />
    </Suspense>
  );
}

async function Webhooks() {
  const d = await getWebhooks();
  return (
    <>
      <PageHeader
        title="Webhooks"
        description="Endpoints that receive signed events as they happen. Deliveries are retried; an endpoint that keeps failing is paused and shows up in the exception queue."
        actions={<CreateWebhookDialog events={d.events.map((e) => ({ type: e.type, label: e.label }))} />}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Endpoint</TableHead>
              <TableHead>Events</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.endpoints.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={3} className="h-24 text-center text-muted-foreground">
                  No endpoints yet.
                </TableCell>
              </TableRow>
            ) : (
              d.endpoints.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="max-w-96">
                    <Link href={`/integrations/webhooks/${e.id}`} className="block truncate font-medium text-primary hover:underline">
                      {e.url}
                    </Link>
                    {e.description && <span className="text-xs text-muted-foreground">{e.description}</span>}
                  </TableCell>
                  <TableCell className="max-w-64 text-xs text-muted-foreground">{e.eventTypes.join(", ")}</TableCell>
                  <TableCell>
                    <Badge variant={WEBHOOK_STATUS_TONES[e.status] ?? "outline"}>{e.status[0]!.toUpperCase() + e.status.slice(1)}</Badge>
                    {e.pausedReason && <span className="block max-w-56 text-xs text-muted-foreground">{e.pausedReason}</span>}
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
