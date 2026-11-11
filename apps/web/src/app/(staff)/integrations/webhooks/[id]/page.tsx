import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getWebhookPage } from "@/data/integrations";
import { formatWhen } from "@/lib/dates";
import { DELIVERY_STATUS_TONES, WEBHOOK_STATUS_TONES, deliveryLine } from "@/lib/payments-view";
import { EditWebhookDialog, RedeliverButton, WebhookControls } from "../webhook-dialogs";

export const metadata = { title: "Webhook endpoint" };

export default function WebhookRoute({ params, searchParams }: PageProps<"/integrations/webhooks/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/integrations/webhooks" />}>
        <ArrowLeftIcon />
        Webhooks
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Endpoint params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Endpoint({ params, searchParams }: { params: PageProps<"/integrations/webhooks/[id]">["params"]; searchParams: PageProps<"/integrations/webhooks/[id]">["searchParams"] }) {
  const { id } = await params;
  const { status } = await searchParams;
  const d = await getWebhookPage(id, typeof status === "string" ? status : undefined);
  const e = d.endpoint;
  return (
    <>
      <PageHeader
        eyebrow="Webhook endpoint"
        title={e.url}
        description={
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Badge variant={WEBHOOK_STATUS_TONES[e.status] ?? "outline"}>{e.status}</Badge>
            {e.pausedReason && <span>{e.pausedReason}</span>}
            <span>{e.eventTypes.join(", ")}</span>
          </div>
        }
        actions={
          <>
            <EditWebhookDialog id={e.id} url={e.url} description={e.description} eventTypes={e.eventTypes} events={d.events.map((x) => ({ type: x.type, label: x.label }))} />
            <WebhookControls id={e.id} status={e.status} />
          </>
        }
      />
      <h2 className="mb-2 font-semibold">Delivery log</h2>
      <ListFilters filters={[{ param: "status", label: "Any status", options: [{ value: "pending", label: "Retrying" }, { value: "delivered", label: "Delivered" }, { value: "failed", label: "Failed" }] }]} />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Event</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>What happened</TableHead>
              <TableHead>Queued</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.deliveries.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No deliveries yet. Send a test to see one.
                </TableCell>
              </TableRow>
            ) : (
              d.deliveries.map((x) => (
                <TableRow key={x.id}>
                  <TableCell className="font-mono text-xs">
                    {x.eventType}
                    {x.redeliveryOfId && <span className="block font-sans text-muted-foreground">redelivery</span>}
                  </TableCell>
                  <TableCell>
                    <Badge variant={DELIVERY_STATUS_TONES[x.status]}>{x.status === "pending" ? "Retrying" : x.status[0]!.toUpperCase() + x.status.slice(1)}</Badge>
                  </TableCell>
                  <TableCell className="max-w-md text-muted-foreground">
                    {deliveryLine(x)}
                    {x.status === "pending" && x.nextAttemptAt && <span className="block text-xs">next try {formatWhen(x.nextAttemptAt, d.locale, d.timeZone)}</span>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatWhen(x.createdAt, d.locale, d.timeZone)}</TableCell>
                  <TableCell className="text-right">{x.status !== "pending" && <RedeliverButton id={x.id} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
