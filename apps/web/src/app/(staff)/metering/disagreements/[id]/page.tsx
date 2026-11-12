import { ArrowLeftIcon, GavelIcon, MapPinIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getDisagreement, type DisagreementPage } from "@/data/disagreements";
import { formatWhen } from "@/lib/dates";
import { documentHref } from "@/lib/billing-view";
import { disputeFromDisagreementHref } from "@/lib/collections-money-view";
import { SOURCE_LABELS, flagMarks } from "@/lib/metering-view";
import {
  COMPARISON_REASON_LABELS,
  DISAGREEMENT_ORIGIN_LABELS,
  DISAGREEMENT_REASON_LABELS,
  DISAGREEMENT_STATE_LABELS,
  DISAGREEMENT_STATE_TONES,
  PLAUSIBILITY_LABELS,
  PLAUSIBILITY_TONES,
  PRIORITY_LABELS,
  PRIORITY_TONES,
  STEP_LABELS,
  elapsedText,
} from "@/lib/portal-view";
import { AcceptCustomerDialog, ConfirmStaffDialog, RereadDialog } from "../resolve-dialogs";

export const metadata = { title: "Reading disagreement" };

export default function DisagreementPageRoute({ params }: PageProps<"/metering/disagreements/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/metering/disagreements" />}>
        <ArrowLeftIcon />
        Reading disagreements
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Case params={params} />
      </Suspense>
    </>
  );
}

type Reading = DisagreementPage["c"]["customerReading"];

function ReadingCard({ title, r, d, photo }: { title: string; r: Reading; d: DisagreementPage; photo: { url: string; fileName: string } | undefined }) {
  const reader = r.readerUserId ? (d.people.find((p) => p.id === r.readerUserId)?.name ?? "A colleague") : null;
  const marks = flagMarks(r.flags);
  return (
    <section className="grid content-start gap-3 rounded-xl border bg-card p-4" aria-label={title}>
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="text-3xl font-semibold tabular">{r.value}</p>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="label-caps text-muted-foreground">Read</dt>
          <dd>{formatWhen(r.readAt, d.locale, d.timeZone)}</dd>
        </div>
        <div>
          <dt className="label-caps text-muted-foreground">Source</dt>
          <dd>{SOURCE_LABELS[r.source as keyof typeof SOURCE_LABELS] ?? r.source}</dd>
        </div>
        <div>
          <dt className="label-caps text-muted-foreground">Reader</dt>
          <dd>{reader ?? (r.source === "customer" ? "The customer" : "Not recorded")}</dd>
        </div>
        <div>
          <dt className="label-caps text-muted-foreground">Previous cleared reading</dt>
          <dd className="tabular">{r.previousValue ?? "None"}</dd>
        </div>
        <div>
          <dt className="label-caps text-muted-foreground">Units since then</dt>
          <dd className="tabular">{r.units ?? "-"}</dd>
        </div>
        <div>
          <dt className="label-caps text-muted-foreground">Position</dt>
          <dd className="flex items-center gap-1">
            {r.latitude !== null && r.longitude !== null ? (
              <>
                <MapPinIcon className="size-4" />
                <span className="tabular">
                  {r.latitude.toFixed(5)}, {r.longitude.toFixed(5)}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground">Not recorded</span>
            )}
          </dd>
        </div>
      </dl>
      {marks.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Checks">
          {marks.map((m) => (
            <li key={m.code}>
              <Badge variant={m.blocking ? "warning" : "secondary"} title={m.label}>
                {m.code === "AGREES_WITH_STAFF" ? "Agrees with the reader's reading" : m.label}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {r.fileId ? (
        photo ? (
          <a href={photo.url} target="_blank" rel="noreferrer" className="block">
            {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived storage link, not a known host */}
            <img src={photo.url} alt={`Dial photo, ${title.toLowerCase()}`} className="max-h-72 w-full rounded-lg border object-contain" />
            <span className="mt-1 block text-xs text-muted-foreground">{photo.fileName} (opens full size)</span>
          </a>
        ) : (
          <p className="text-sm text-muted-foreground">A photo was sent but its link is not available.</p>
        )
      ) : (
        <p className="text-sm text-muted-foreground">No photo.</p>
      )}
    </section>
  );
}

async function Case({ params }: { params: PageProps<"/metering/disagreements/[id]">["params"] }) {
  const { id } = await params;
  const d = await getDisagreement(id);
  const c = d.c;
  const open = c.state === "open";
  const person = (userId: string | null) => (userId ? (d.people.find((p) => p.id === userId)?.name ?? "A colleague") : "System");
  const cmp = c.comparison;
  const num = (n: number | null, digits = 1) => (n === null ? "-" : (Math.round(n * 10 ** digits) / 10 ** digits).toString());
  return (
    <>
      <PageHeader
        eyebrow={DISAGREEMENT_ORIGIN_LABELS[c.origin] ?? c.origin}
        title={c.reference}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant={DISAGREEMENT_STATE_TONES[c.state]}>{DISAGREEMENT_STATE_LABELS[c.state]}</Badge>
            <Badge variant={PRIORITY_TONES[c.priority]}>{PRIORITY_LABELS[c.priority]} priority</Badge>
            <span>{DISAGREEMENT_REASON_LABELS[c.reason] ?? c.reason}</span>
            {d.accountNumber && (
              <Link href={`/accounts/${encodeURIComponent(d.accountNumber)}`} className="text-primary hover:underline">
                {d.accountNumber}
                {d.customerName ? ` · ${d.customerName}` : ""}
              </Link>
            )}
          </span>
        }
      />
      <div className="grid max-w-5xl gap-6">
        <div className="grid gap-4 md:grid-cols-2">
          <ReadingCard title="Meter reader's reading" r={c.staffReading} d={d} photo={c.staffReading.fileId ? c.photos[c.staffReading.fileId] : undefined} />
          <ReadingCard title="Customer's reading" r={c.customerReading} d={d} photo={c.customerReading.fileId ? c.photos[c.customerReading.fileId] : undefined} />
        </div>

        <section className="grid gap-3 rounded-xl border bg-card p-4" aria-label="Comparison">
          <h2 className="text-lg font-semibold">The comparison now</h2>
          <p className="text-sm">
            <Badge variant={cmp.agree ? "success" : "warning"}>{cmp.agree ? "The readings agree" : "The readings disagree"}</Badge>{" "}
            <span className="text-muted-foreground">{COMPARISON_REASON_LABELS[cmp.reason] ?? cmp.reason}</span>
          </p>
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="label-caps text-muted-foreground">Customer minus reader</dt>
              <dd className="tabular">{cmp.difference > 0 ? `+${cmp.difference}` : cmp.difference} units</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Customer read</dt>
              <dd>{elapsedText(cmp.elapsedDays)}</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Usual daily use</dt>
              <dd className="tabular">{num(cmp.averageDaily)} units a day</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Use the days would explain</dt>
              <dd className="tabular">{num(cmp.expectedUsage)} units</dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Gap that still counts as agreeing</dt>
              <dd className="tabular">{num(cmp.allowedGap)} units</dd>
            </div>
            <div />
            <div>
              <dt className="label-caps text-muted-foreground">Consumption implied by the reader&apos;s reading</dt>
              <dd className="flex flex-wrap items-center gap-2">
                <span className="tabular">{cmp.implied.staff ?? "-"} units</span>
                <Badge variant={PLAUSIBILITY_TONES[cmp.plausibility.staff]}>{PLAUSIBILITY_LABELS[cmp.plausibility.staff]}</Badge>
              </dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Consumption implied by the customer&apos;s reading</dt>
              <dd className="flex flex-wrap items-center gap-2">
                <span className="tabular">{cmp.implied.customer ?? "-"} units</span>
                <Badge variant={PLAUSIBILITY_TONES[cmp.plausibility.customer]}>{PLAUSIBILITY_LABELS[cmp.plausibility.customer]}</Badge>
              </dd>
            </div>
          </dl>
        </section>

        <section className="grid gap-2 rounded-xl border bg-card p-4" aria-label="Bill status">
          <h2 className="text-lg font-semibold">Billing</h2>
          <p className="text-sm">
            {c.billing.billed ? (
              <>
                The period is <strong>already billed</strong>
                {c.billing.invoiceNumber && (
                  <>
                    {" "}
                    (invoice{" "}
                    {c.billId && d.accountNumber ? (
                      <Link href={documentHref(d.accountNumber, c.billId)} className="text-primary hover:underline">
                        {c.billing.invoiceNumber}
                      </Link>
                    ) : (
                      c.billing.invoiceNumber
                    )}
                    )
                  </>
                )}
                . Accepting the customer&apos;s reading raises a billing correction; post it from{" "}
                {d.accountNumber ? (
                  <Link href={`/accounts/${encodeURIComponent(d.accountNumber)}`} className="text-primary hover:underline">
                    the account page
                  </Link>
                ) : (
                  "the account page"
                )}
                {d.canPostCorrection ? "." : " (it needs someone who may run billing)."}
              </>
            ) : (
              "The period is not billed yet, so the reading you keep is the one the bill will use."
            )}
          </p>
        </section>

        {open && d.canResolve && (
          <section className="flex flex-wrap gap-2" aria-label="Decide">
            <ConfirmStaffDialog id={c.id} reference={c.reference} />
            <AcceptCustomerDialog id={c.id} reference={c.reference} billed={c.billing.billed} invoiceNumber={c.billing.invoiceNumber} />
            {!c.rereadRequested && <RereadDialog id={c.id} reference={c.reference} people={d.people} />}
          </section>
        )}
        {open && !d.canResolve && <p className="text-sm text-muted-foreground">Deciding a case needs permission to approve readings.</p>}

        {d.canOpenDispute && d.accountNumber && (
          <section className="flex flex-wrap items-center gap-3" aria-label="Dispute">
            <Button variant="outline" render={<Link href={disputeFromDisagreementHref(d.accountNumber, c)} />}>
              <GavelIcon />
              Open a dispute
            </Button>
            <span className="text-sm text-muted-foreground">For a bill the customer disputes because of this reading.{open ? " The case is linked to this disagreement." : " This disagreement is resolved, so the case is not linked to it."} The case keeps the account off the disconnection list while it is open.</span>
          </section>
        )}

        <section className="grid gap-2">
          <h2 className="text-lg font-semibold">Steps</h2>
          <ol className="grid gap-2">
            <li className="rounded-xl border bg-card p-3 text-sm">
              <span className="font-medium">Opened</span> <span className="text-muted-foreground">· {formatWhen(c.openedAt, d.locale, d.timeZone)}</span>
            </li>
            {c.steps.map((s) => (
              <li key={s.seq} className="rounded-xl border bg-card p-3 text-sm">
                <p>
                  <span className="font-medium">{STEP_LABELS[s.kind] ?? s.kind}</span>{" "}
                  <span className="text-muted-foreground">
                    · {person(s.actorUserId)} · {formatWhen(s.createdAt, d.locale, d.timeZone)}
                  </span>
                </p>
                {s.reason && <p className="mt-1">{s.reason}</p>}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}
