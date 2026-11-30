import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MessageStateBadge } from "@/components/communications/badges";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getMessagePage } from "@/data/communications";
import { formatWhen } from "@/lib/dates";
import { CHANNEL_LABELS, PURPOSE_LABELS, RECEIPT_OUTCOME_TONES, canResend, canRetry } from "@/lib/communications-view";
import { ResendDialog, RetryMessageButton } from "../message-actions";

export const metadata = { title: "Message" };

export default function MessageRoute({ params }: PageProps<"/communications/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/communications" />}>
        <ArrowLeftIcon />
        Messages
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Message params={params} />
      </Suspense>
    </>
  );
}

async function Message({ params }: { params: PageProps<"/communications/[id]">["params"] }) {
  const { id } = await params;
  const d = await getMessagePage(id);
  const m = d.message;
  const when = (x: Date | string | null) => (x ? formatWhen(x, d.locale, d.timeZone) : "-");
  const facts: [string, React.ReactNode][] = [
    ["Purpose", PURPOSE_LABELS[m.purpose]],
    ["Channel", CHANNEL_LABELS[m.channel]],
    [
      "To",
      d.to.href ? (
        <Link key="to" href={d.to.href} className="text-primary hover:underline">
          {d.to.text}
        </Link>
      ) : (
        <span key="to" className={d.to.staff ? undefined : "font-mono text-xs"}>
          {d.to.text}
        </span>
      ),
    ],
    ["Template", `${m.templateKey} (${m.language})`],
    ["Created", when(m.createdAt)],
    ["Delivered", when(m.deliveredAt)],
    ["Attempts", String(m.attempts)],
    ["Provider", m.provider ? `${m.provider}${m.providerReference ? `, ${m.providerReference}` : ""}` : "none yet"],
    ["Cost", m.cost !== null && m.currency ? <MoneyText key="c" value={{ amountMinor: m.cost, currency: m.currency }} locale={d.locale} /> : "none yet"],
  ];
  return (
    <>
      <PageHeader
        eyebrow={PURPOSE_LABELS[m.purpose]}
        title={`Message to ${d.to.text}`}
        description={
          <span className="mt-1 flex flex-wrap items-center gap-2">
            <MessageStateBadge state={m.status} />
            {m.lastError && <span>{m.lastError}</span>}
          </span>
        }
        actions={
          d.can.send && (
            <>
              {canRetry(m.status) && <RetryMessageButton messageId={m.id} />}
              {canResend(m) && <ResendDialog messageId={m.id} />}
            </>
          )
        }
      />
      <dl className="mb-6 grid max-w-3xl gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
        {facts.map(([label, value]) => (
          <div key={label} className="flex gap-2">
            <dt className="w-28 shrink-0 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <section aria-labelledby="body" className="mb-6 max-w-3xl">
        <h2 id="body" className="mb-2 font-semibold">
          Text sent
        </h2>
        <p className="whitespace-pre-wrap rounded-xl border bg-card p-4 text-sm">{m.body}</p>
      </section>
      <section aria-labelledby="receipts" className="max-w-3xl">
        <h2 id="receipts" className="mb-2 font-semibold">
          Provider receipts
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Received</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead>Provider</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.receipts.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={4} className="h-16 text-center text-muted-foreground">
                    No receipts yet.
                  </TableCell>
                </TableRow>
              ) : (
                d.receipts.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="whitespace-nowrap">{when(r.receivedAt)}</TableCell>
                    <TableCell>
                      <Badge variant={RECEIPT_OUTCOME_TONES[r.outcome] ?? "secondary"}>{r.outcome}</Badge>
                    </TableCell>
                    <TableCell>{r.provider}</TableCell>
                    <TableCell className="text-muted-foreground">{r.detail ?? ""}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>
    </>
  );
}
