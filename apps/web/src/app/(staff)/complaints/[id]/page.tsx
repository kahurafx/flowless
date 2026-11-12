import { ArrowLeftIcon, GavelIcon, ImageIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getComplaintPage } from "@/data/portal";
import { formatWhen } from "@/lib/dates";
import { COMPLAINT_EVENT_LABELS, COMPLAINT_MOVES, COMPLAINT_STATUS_LABELS, COMPLAINT_STATUS_TONES, OVERDUE_LABELS, hoursText } from "@/lib/portal-view";
import { AssignDialog, LinkDisputeDialog, MoveDialog, RespondDialog } from "../complaint-actions";

export const metadata = { title: "Complaint" };

export default function ComplaintPage({ params }: PageProps<"/complaints/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/complaints" />}>
        <ArrowLeftIcon />
        Complaints
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Complaint params={params} />
      </Suspense>
    </>
  );
}

async function Complaint({ params }: { params: PageProps<"/complaints/[id]">["params"] }) {
  const { id } = await params;
  const d = await getComplaintPage(id);
  const c = d.complaint;
  const person = (userId: string | null) => (userId ? (d.people.find((p) => p.id === userId)?.name ?? "A colleague") : null);
  const when = (x: Date | string) => formatWhen(x, d.locale, d.timeZone);
  const moves = COMPLAINT_MOVES[c.status];
  const closed = c.status === "closed";
  return (
    <>
      <PageHeader
        eyebrow={d.categoryLabel}
        title={c.reference}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant={COMPLAINT_STATUS_TONES[c.status]}>{COMPLAINT_STATUS_LABELS[c.status]}</Badge>
            {c.overdue && <Badge variant="destructive">Overdue: {OVERDUE_LABELS[c.overdue].toLowerCase()}</Badge>}
            <span>Open for {hoursText(c.ageHours)}</span>
          </span>
        }
        actions={!closed && <RespondDialog id={c.id} />}
      />
      <div className="grid max-w-4xl gap-6">
        <section className="grid gap-3 rounded-xl border bg-card p-4">
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="label-caps text-muted-foreground">Customer</dt>
              <dd>
                <Link href={`/accounts/customers/${c.customerId}`} className="text-primary hover:underline">
                  {c.customerName ?? "Customer"}
                </Link>
              </dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Account</dt>
              <dd>
                {d.accountNumber ? (
                  <Link href={`/accounts/${encodeURIComponent(d.accountNumber)}`} className="text-primary hover:underline">
                    {d.accountNumber}
                  </Link>
                ) : (
                  "Not about one account"
                )}
              </dd>
            </div>
            <div>
              <dt className="label-caps text-muted-foreground">Assigned to</dt>
              <dd className="flex flex-wrap items-center gap-2">
                {person(c.assigneeUserId) ?? <span className="text-muted-foreground">Team queue</span>}
                {!closed && <AssignDialog id={c.id} current={c.assigneeUserId} people={d.people} myId={d.myId} />}
              </dd>
            </div>
          </dl>
          <div>
            <p className="label-caps text-muted-foreground">What the customer wrote</p>
            <p className="mt-1 whitespace-pre-wrap text-sm">{c.body}</p>
          </div>
          <div>
            <p className="label-caps text-muted-foreground">Linked cases</p>
            {c.links.length === 0 ? (
              <p className="mt-1 text-sm text-muted-foreground">None. A case in another module links here when it takes the complaint on.</p>
            ) : (
              <ul className="mt-1 text-sm">
                {c.links.map((l) => (
                  <li key={`${l.kind}:${l.ref}`}>
                    {l.kind === "dispute" && d.collections.licensed ? (
                      <>
                        Dispute:{" "}
                        <Link href={`/collections/disputes?q=${encodeURIComponent(l.ref)}`} className="font-mono text-xs text-primary underline">
                          {l.ref}
                        </Link>
                      </>
                    ) : (
                      <>
                        {l.kind}: <span className="font-mono text-xs">{l.ref}</span>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {d.collections.canOpen && !closed && (
              <div className="mt-2 flex flex-wrap gap-2">
                {d.accountNumber && (
                  <Button variant="outline" render={<Link href={`/collections/disputes/new?account=${encodeURIComponent(d.accountNumber)}&complaint=${c.id}`} />}>
                    <GavelIcon />
                    Open a dispute from this complaint
                  </Button>
                )}
                {d.collections.disputes.filter((x) => !c.links.some((l) => l.kind === "dispute" && l.ref === x.reference)).length > 0 && (
                  <LinkDisputeDialog id={c.id} disputes={d.collections.disputes.filter((x) => !c.links.some((l) => l.kind === "dispute" && l.ref === x.reference))} />
                )}
              </div>
            )}
          </div>
        </section>

        {moves.length > 0 && (
          <section className="flex flex-wrap items-center gap-2" aria-label="Change the status">
            <span className="text-sm text-muted-foreground">Move to:</span>
            {moves.map((to) => (
              <MoveDialog key={to} id={c.id} to={to} />
            ))}
          </section>
        )}

        <section className="grid gap-2">
          <h2 className="text-lg font-semibold">Timeline</h2>
          <ol className="grid gap-2">
            {c.timeline.map((e) => (
              <li key={e.seq} className={e.internal ? "rounded-xl border border-dashed bg-muted/40 p-3" : "rounded-xl border bg-card p-3"}>
                <p className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{COMPLAINT_EVENT_LABELS[e.kind] ?? e.kind}</span>
                  {e.kind === "status" && e.status && <Badge variant={COMPLAINT_STATUS_TONES[e.status as keyof typeof COMPLAINT_STATUS_TONES] ?? "secondary"}>{COMPLAINT_STATUS_LABELS[e.status as keyof typeof COMPLAINT_STATUS_LABELS] ?? e.status}</Badge>}
                  {e.internal && <Badge variant="outline">Internal, not shown to the customer</Badge>}
                  <span className="text-muted-foreground">
                    {e.actorKind === "customer" ? "Customer" : e.actorKind === "system" ? "System" : (person(e.actorRef) ?? "Staff")} · {when(e.at)}
                  </span>
                </p>
                {e.kind === "assigned" && <p className="text-sm text-muted-foreground">{e.assigneeUserId ? `To ${person(e.assigneeUserId)}` : "Returned to the team queue"}</p>}
                {e.kind === "linked" && <p className="text-sm text-muted-foreground">{e.linkKind}: {e.linkRef}</p>}
                {e.body && <p className="mt-1 whitespace-pre-wrap text-sm">{e.body}</p>}
                {e.fileIds.length > 0 && (
                  <ul className="mt-1 grid gap-1 text-sm" aria-label="Photos attached">
                    {e.fileIds.map((fileId, i) => {
                      const photo = d.photos.find((p) => p.fileId === fileId);
                      return (
                        <li key={fileId} className="flex items-center gap-1">
                          <ImageIcon className="size-4 text-muted-foreground" aria-hidden />
                          {photo ? (
                            <a href={photo.url} target="_blank" rel="noopener noreferrer" className="text-primary underline">
                              {photo.fileName || `Photo ${i + 1}`}
                              <span className="sr-only"> (opens in a new tab; the link expires shortly)</span>
                            </a>
                          ) : (
                            <span className="text-muted-foreground">Photo {i + 1} is not available to download</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}
