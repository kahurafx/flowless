import { money } from "@flowless/shared-types";
import { AlertTriangleIcon, ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { MoneyText } from "@/components/money-text";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getDisputePage } from "@/data/collections-money";
import { documentHref } from "@/lib/billing-view";
import {
  DISPUTE_EVENT_LABELS,
  DISPUTE_ORIGIN_LABELS,
  DISPUTE_OUTCOME_LABELS,
  DISPUTE_STATUS_LABELS,
  DISPUTE_STATUS_TONES,
  approvalProgress,
  bpText,
  disputeAllowed,
  eventAmount,
  findingOf,
  lastRebateFailure,
  meterConditionLabel,
} from "@/lib/collections-money-view";
import { formatWhen } from "@/lib/dates";
import { amountText } from "@/lib/money-input";
import { CancelDialog, DecideDialog, FindingDialog, InspectionDialog, LinkDialog, NoteDialog, RetryRebateButton } from "./dispute-dialogs";

export const metadata = { title: "Dispute" };

export default function DisputePage({ params }: PageProps<"/collections/disputes/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/collections/disputes" />}>
        <ArrowLeftIcon />
        Disputes
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Dispute params={params} />
      </Suspense>
    </>
  );
}

async function Dispute({ params }: { params: PageProps<"/collections/disputes/[id]">["params"] }) {
  const { id } = await params;
  const d = await getDisputePage(id);
  const c = d.dispute;
  const person = (userId: string | null) => (userId ? (d.people.find((p) => p.id === userId)?.name ?? "A colleague") : null);
  const when = (x: Date | string) => formatWhen(x, d.locale, d.timeZone);
  const failure = lastRebateFailure(c.events);
  const allowed = disputeAllowed({ status: c.status, workOrderId: c.workOrderId, inspectionPending: c.inspectionPending, hasFailure: failure !== null });
  const m = (v: bigint) => <MoneyText value={money(v, d.currency)} locale={d.locale} />;
  const findings = c.events.filter((e) => e.kind === "finding_recorded");
  const manage = d.can.manage;

  return (
    <>
      <PageHeader
        eyebrow="Dispute"
        title={c.reference}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant={DISPUTE_STATUS_TONES[c.status]}>{DISPUTE_STATUS_LABELS[c.status]}</Badge>
            {c.outcome && <Badge variant="outline">{DISPUTE_OUTCOME_LABELS[c.outcome]}</Badge>}
            <span>{DISPUTE_ORIGIN_LABELS[c.origin] ?? c.origin}</span>
          </span>
        }
        actions={
          manage && (
            <>
              {allowed.decide && <DecideDialog id={c.id} currency={d.currency} bills={d.decideBills} caps={d.caps ? { percent: bpText(d.caps.maxPercentBp), amount: d.caps.maxAmount ? amountText(BigInt(d.caps.maxAmount), d.currency) : null } : null} />}
              {allowed.retryRebate && <RetryRebateButton id={c.id} />}
            </>
          )
        }
      />
      <div className="grid max-w-4xl gap-6">
        {failure && (
          <p role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              The rebate is approved but the credit note could not be posted: {failure}. The case stays here and an exception is open until it posts.{" "}
              <Link href="/exceptions/queue?type=DISPUTE_REBATE_FAILED" className="underline">
                Open in the exception queue
              </Link>
            </span>
          </p>
        )}

        <section className="grid gap-3 rounded-xl border bg-card p-4" aria-label="The case">
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="label-caps text-muted-foreground">Account</dt>
              <dd>
                {c.accountNumber && d.can.accounts ? (
                  <Link href={`/accounts/${encodeURIComponent(c.accountNumber)}`} className="text-primary hover:underline">
                    {c.accountNumber}
                  </Link>
                ) : (
                  (c.accountNumber ?? "-")
                )}{" "}
                {c.customerName && <span className="text-muted-foreground">· {c.customerName}</span>}
              </dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Disputed</dt>
              <dd>
                {c.billNumber && c.accountNumber && c.billDocumentId && d.can.billing ? (
                  <Link href={documentHref(c.accountNumber, c.billDocumentId)} className="text-primary hover:underline">
                    Bill {c.billNumber}
                  </Link>
                ) : c.billNumber ? (
                  `Bill ${c.billNumber}`
                ) : c.period ? (
                  `Period ${c.period}`
                ) : (
                  "The account in general"
                )}
                {d.bill && <span className="text-muted-foreground"> · {m(d.bill.total)}</span>}
              </dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Opened</dt>
              <dd>
                {person(c.openedByUserId) ?? "System"}, {when(c.createdAt)}
              </dd>
            </div>
            {c.rebateAmount !== null && (
              <div>
                <dt className="label-caps text-muted-foreground">Rebate</dt>
                <dd className="font-medium">{m(c.rebateAmount)}</dd>
              </div>
            )}
            {c.creditNumber && c.creditDocumentId && (
              <div>
                <dt className="label-caps text-muted-foreground">Credit note</dt>
                <dd>
                  {c.accountNumber && d.can.billing ? (
                    <Link href={documentHref(c.accountNumber, c.creditDocumentId)} className="text-primary hover:underline">
                      {c.creditNumber}
                    </Link>
                  ) : (
                    c.creditNumber
                  )}
                </dd>
              </div>
            )}
          </dl>
          <div>
            <p className="label-caps text-muted-foreground">What the customer disputes</p>
            <p className="mt-1 whitespace-pre-wrap text-sm">{c.summary}</p>
          </div>
          <div className="text-sm">
            <p className="label-caps text-muted-foreground">Linked records</p>
            {!c.complaintId && !c.disagreementId ? (
              <p className="mt-1 text-muted-foreground">None.</p>
            ) : (
              <ul className="mt-1 grid gap-1">
                {c.complaintId && (
                  <li>
                    {d.modules.portal ? (
                      <Link href={`/complaints/${c.complaintId}`} className="text-primary hover:underline">
                        Portal complaint
                      </Link>
                    ) : (
                      "A portal complaint"
                    )}
                  </li>
                )}
                {c.disagreementId && (
                  <li>
                    {d.modules.metering ? (
                      <Link href={`/metering/disagreements/${c.disagreementId}`} className="text-primary hover:underline">
                        Reading disagreement
                      </Link>
                    ) : (
                      "A reading disagreement"
                    )}
                  </li>
                )}
              </ul>
            )}
          </div>
          {manage && allowed.link && (d.linkOptions.complaints.length > 0 || d.linkOptions.disagreements.length > 0) && (
            <div>
              <LinkDialog id={c.id} complaints={d.linkOptions.complaints} disagreements={d.linkOptions.disagreements} />
            </div>
          )}
        </section>

        <section className="grid gap-3 rounded-xl border bg-card p-4" aria-label="Inspection and findings">
          <h2 className="text-lg font-semibold">Inspection and findings</h2>
          {c.workOrderId && (
            <p className="text-sm">
              {c.inspectionPending ? "Waiting for the crew: " : "Inspection job "}
              {d.modules.workOrders ? (
                <Link href={`/work-orders/${c.workOrderId}`} className="text-primary underline">
                  {c.workOrderCode ?? "open the job"}
                </Link>
              ) : (
                (c.workOrderCode ?? "a job")
              )}
              . The photos and the position the crew captured are on the job.
              {c.inspectionPending && " The case cannot be decided until the finding comes in."}
            </p>
          )}
          {findings.length === 0 ? (
            <p className="text-sm text-muted-foreground">No finding yet. Ask for an inspection if the meter or the reading is in question, or record what you know.</p>
          ) : (
            <ul className="grid gap-2">
              {findings.map((e) => {
                const f = findingOf(e.data);
                return (
                  <li key={e.seq} className="rounded-lg border p-3 text-sm">
                    <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
                      <Badge variant="outline">{f.source === "work_order" ? "From the inspection job" : "Recorded by the office"}</Badge>
                      {when(e.createdAt)}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap">{f.finding}</p>
                    <p className="mt-1 text-muted-foreground">
                      {f.meterCondition && <>Meter: {meterConditionLabel(f.meterCondition)}. </>}
                      {f.meterReading && <>Reading: {f.meterReading}. </>}
                      {f.evidence && <>Evidence: {f.evidence}.</>}
                    </p>
                    {f.workOrderId && d.modules.workOrders && (
                      <Link href={`/work-orders/${f.workOrderId}`} className="text-primary underline">
                        Photos and position on {f.workOrderCode ?? "the job"}
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {manage && (
            <div className="flex flex-wrap gap-2">
              {allowed.requestInspection && <InspectionDialog id={c.id} workOrdersLicensed={d.modules.workOrdersLicensed} />}
              {allowed.recordFinding && <FindingDialog id={c.id} />}
            </div>
          )}
        </section>

        {c.approvalId && (
          <section className="grid gap-2 rounded-xl border bg-card p-4" aria-label="Rebate approval">
            <h2 className="text-lg font-semibold">Rebate approval</h2>
            {d.approval ? (
              <>
                <p className="text-sm">
                  {d.approval.amount !== null && <>{m(d.approval.amount)} · </>}
                  <Badge variant={d.approval.status === "approved" ? "success" : d.approval.status === "pending" ? "warning" : "destructive"}>{approvalProgress(d.approval)}</Badge>
                </p>
                <ol className="grid gap-1 text-sm">
                  {d.approval.levels.map((l, i) => {
                    const decision = d.approval!.decisions.find((x) => x.level === i);
                    return (
                      <li key={i} className="flex flex-wrap gap-2">
                        <span className="font-medium">
                          Level {i + 1}: {l}
                        </span>
                        <span className="text-muted-foreground">
                          {decision ? `${decision.decision === "approve" ? "Approved" : "Rejected"} by ${person(decision.byUserId) ?? "a colleague"}, ${when(decision.decidedAt)}${decision.note ? `. ${decision.note}` : ""}` : i === d.approval!.level && d.approval!.status === "pending" ? "Waiting" : "Not reached"}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">The approval request is held by the approvers; you do not take part in it.</p>
            )}
            <p className="text-sm">
              Approvers decide on the{" "}
              <Link href="/approvals?view=open" className="text-primary underline">
                Approvals
              </Link>{" "}
              page: first the accountant, then the manager, each a different person who did not open the case.
            </p>
          </section>
        )}

        {manage && (allowed.note || allowed.cancel) && (
          <section className="flex flex-wrap gap-2" aria-label="Other actions">
            {allowed.note && <NoteDialog id={c.id} />}
            {allowed.cancel && <CancelDialog id={c.id} />}
          </section>
        )}

        <section className="grid gap-2">
          <h2 className="text-lg font-semibold">Timeline</h2>
          <ol className="grid gap-2">
            {c.events.map((e) => {
              const amount = eventAmount(e.data);
              return (
                <li key={e.seq} className="rounded-xl border bg-card p-3">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{DISPUTE_EVENT_LABELS[e.kind] ?? e.kind}</span>
                    <span className="text-muted-foreground">
                      {person(e.actorUserId) ?? "System"} · {when(e.createdAt)}
                    </span>
                    {amount !== null && m(amount)}
                  </p>
                  {e.note && <p className="mt-1 whitespace-pre-wrap text-sm">{e.note}</p>}
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </>
  );
}
