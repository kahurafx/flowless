"use client";

import { CheckCheckIcon, FileCheckIcon, SkipForwardIcon } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { MoneyText } from "@/components/money-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { ReviewRow } from "@/data/final-bill-review";
import { formatWhen } from "@/lib/dates";
import { bulkTargets, canAct, canIssue, RECOMMENDATION_HELP, RECOMMENDATION_TONES, REVIEW_REASON_LABELS, summarizeBulk, waitedLabel, type BulkItem, type ReviewReason } from "@/lib/final-bill-review-view";
import { bulkDoneAction, issueFinalAction, issueStoredAction, skipFinalAction } from "./actions";

interface Frame {
  currency: string;
  locale: string;
  timeZone: string;
  /** `billing:run`: wayfinding, the procedures enforce. */
  canRun: boolean;
  /** The organization's people, for names of who disconnected. */
  people: { id: string; name: string }[];
  checked: { metering: boolean; inventory: boolean; workOrders: boolean };
}

const accountLabel = (r: ReviewRow) => r.account?.number ?? r.eventId.slice(0, 8);

/**
 * B-12: the month's disconnections with what is known about each and what to do. Issue (with an optional corrected
 * dial), skip (reason required) and a bulk issue for the rows marked ready, one idempotent call per row with a result
 * list. Every status is words as well as colour.
 */
export function ReviewTable({ rows, frame }: { rows: ReviewRow[]; frame: Frame }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [results, setResults] = useState<BulkItem[] | null>(null);
  const [running, setRunning] = useState(false);
  const [, start] = useTransition();
  const targets = bulkTargets(rows);
  const targetIds = targets.map((r) => r.pending!.id);
  const selectable = frame.canRun && targets.length > 0;
  const allChosen = targetIds.length > 0 && targetIds.every((id) => chosen.includes(id));
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const now = new Date();
  const detail = rows.find((r) => r.eventId === open) ?? null;
  const nameOf = (id: string | null) => (id ? (frame.people.find((p) => p.id === id)?.name ?? "A colleague") : "The system");

  // One call per row, in order: a failure on one row never stops the others, and a repeat of a finished row is a replay.
  const bulk = () =>
    start(async () => {
      setRunning(true);
      const out: BulkItem[] = [];
      for (const id of chosen) {
        const row = rows.find((r) => r.pending?.id === id);
        const label = row ? accountLabel(row) : id.slice(0, 8);
        try {
          const result = await issueStoredAction({ id });
          if (result.error !== null) out.push({ id, label, outcome: "failed", message: result.error });
          else if (!result.data.replayed && result.data.documentId === null) out.push({ id, label, outcome: "not_billed" });
          else out.push({ id, label, outcome: result.data.replayed ? "replayed" : "issued" });
        } catch {
          out.push({ id, label, outcome: "failed", message: "The request did not complete; try this one again" });
        }
        setResults([...out]);
      }
      setChosen([]);
      setRunning(false);
      await bulkDoneAction();
    });

  return (
    <>
      {frame.canRun && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Button onClick={bulk} disabled={running || chosen.length === 0}>
            <CheckCheckIcon />
            Issue the {chosen.length} selected
          </Button>
          <Button variant="outline" onClick={() => setChosen(allChosen ? [] : targetIds)} disabled={running || targetIds.length === 0}>
            {allChosen ? "Clear selection" : `Select the ${targetIds.length} ready to issue`}
          </Button>
          <span className="text-xs text-muted-foreground">Only rows marked Ready to issue can be selected. Each is issued with the dial the crew read, one after another; a row already issued is not billed again.</span>
        </div>
      )}
      <div aria-live="polite">
        {results && (
          <section aria-labelledby="bulk-result" className="mb-4 rounded-xl border bg-card p-3">
            <h3 id="bulk-result" className="mb-2 text-sm font-medium">
              Result: {summarizeBulk(results)}
              {running ? " (working)" : ""}
            </h3>
            <ul className="grid gap-1 text-sm">
              {results.map((i) => (
                <li key={i.id}>
                  <span className="font-medium">{i.label}</span>: {i.outcome === "issued" ? "final bill issued" : i.outcome === "replayed" ? "was already issued" : i.outcome === "not_billed" ? "not billed, closed as skipped (no reading history)" : `not issued. ${i.message ?? ""}`}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Disconnections of the period with the advice for each final bill</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {selectable && (
                <TableHead scope="col" className="w-10">
                  <Checkbox aria-label="Select every row that is ready to issue" checked={allChosen} onCheckedChange={() => setChosen(allChosen ? [] : targetIds)} />
                </TableHead>
              )}
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Disconnected</TableHead>
              <TableHead scope="col" className="text-right">
                Final dial
              </TableHead>
              <TableHead scope="col">Final bill</TableHead>
              <TableHead scope="col">Checks</TableHead>
              <TableHead scope="col" className="text-right">
                Overdue
              </TableHead>
              <TableHead scope="col">What to do</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={9} className="h-24 text-center text-muted-foreground">
                  No disconnection matches in this period.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => (
                <TableRow key={r.eventId}>
                  {selectable && (
                    <TableCell>
                      {r.pending && targetIds.includes(r.pending.id) ? <Checkbox aria-label={`Select account ${accountLabel(r)}`} checked={chosen.includes(r.pending.id)} onCheckedChange={() => toggle(r.pending!.id)} /> : null}
                    </TableCell>
                  )}
                  <TableCell>
                    {r.account ? (
                      <Link href={`/accounts/${encodeURIComponent(r.account.number)}`} className="font-medium text-primary hover:underline">
                        {r.account.number}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">Account not shown</span>
                    )}
                    <div className="text-xs text-muted-foreground">{r.account?.customerName}</div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{formatWhen(r.occurredAt, frame.locale, frame.timeZone, "date")}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.dial ?? "None"}</TableCell>
                  <TableCell>
                    {r.bill ? (
                      <div>
                        <Badge variant={r.bill.reversed ? "outline" : "secondary"}>{r.bill.reversed ? "Voided" : "Issued"}</Badge>
                        <div className="text-xs">
                          {r.account ? (
                            <Link href={`/accounts/${encodeURIComponent(r.account.number)}/documents/${r.bill.documentId}`} className="text-primary hover:underline">
                              {r.bill.number}
                            </Link>
                          ) : (
                            r.bill.number
                          )}{" "}
                          <MoneyText value={{ amountMinor: r.bill.total, currency: frame.currency }} locale={frame.locale} />
                        </div>
                      </div>
                    ) : r.pending ? (
                      <div>
                        <Badge variant={r.pending.status === "pending" ? "warning" : "secondary"}>{r.pending.status === "pending" ? "Waiting" : r.pending.status === "skipped" ? "Skipped" : r.pending.status === "superseded" ? "Superseded" : "Issued"}</Badge>
                        <div className="text-xs text-muted-foreground">
                          {REVIEW_REASON_LABELS[r.pending.reason as ReviewReason] ?? r.pending.reason}
                          {r.pending.status === "pending" ? `, ${waitedLabel(r.pending.raisedAt, now, frame.timeZone)}` : ""}
                        </div>
                      </div>
                    ) : (
                      <Badge variant="outline">None</Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <Checks row={r} />
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: r.arrears.overdue, currency: frame.currency }} locale={frame.locale} />
                  </TableCell>
                  <TableCell>
                    <Badge variant={RECOMMENDATION_TONES[r.recommendation]}>{r.recommendationLabel}</Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => setOpen(r.eventId)} aria-label={`Details for account ${accountLabel(r)}`}>
                        Details
                      </Button>
                      {frame.canRun && canIssue(r) && r.pending && <IssueDialog row={r} />}
                      {frame.canRun && canAct(r) && r.pending && <SkipDialog row={r} />}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <Sheet open={detail !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent className="overflow-y-auto sm:max-w-lg">
          {detail && <Detail row={detail} frame={frame} actor={nameOf(detail.actorUserId)} />}
        </SheetContent>
      </Sheet>
    </>
  );
}

/** The short flags in the table, each as words. */
function Checks({ row }: { row: ReviewRow }) {
  const marks: { key: string; text: string; tone: "warning" | "destructive" | "info" | "secondary" }[] = [];
  if (row.flags.openDisputes.length > 0) marks.push({ key: "dispute", text: "Open dispute", tone: "destructive" });
  if (row.flags.openDisagreement) marks.push({ key: "disagreement", text: "Reading disagreement", tone: "warning" });
  if (row.flags.pendingClaim) marks.push({ key: "claim", text: "Payment claim", tone: "warning" });
  if (row.readingStatus === "blocked") marks.push({ key: "reading", text: "Reading refused", tone: "warning" });
  if (row.reconnected) marks.push({ key: "back", text: row.reconnected.case ? "Reconnected, dial moved" : "Reconnected", tone: row.reconnected.case ? "destructive" : "info" });
  if (row.meter?.consistencyOpen) marks.push({ key: "meter", text: "Meter records disagree", tone: "warning" });
  else if (row.meter?.removed) marks.push({ key: "removed", text: "Meter taken off", tone: "secondary" });
  else if (row.meter?.stillInstalled) marks.push({ key: "installed", text: "Meter still on", tone: "secondary" });
  if (marks.length === 0) return <span className="text-sm text-muted-foreground">Nothing flagged</span>;
  return (
    <ul className="flex flex-wrap gap-1">
      {marks.map((m) => (
        <li key={m.key}>
          <Badge variant={m.tone}>{m.text}</Badge>
        </li>
      ))}
    </ul>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 border-b py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2">{children}</dd>
    </div>
  );
}

function Detail({ row, frame, actor }: { row: ReviewRow; frame: Frame; actor: string }) {
  const when = (d: Date) => formatWhen(d, frame.locale, frame.timeZone);
  return (
    <>
      <SheetHeader>
        <SheetTitle>Disconnection of {accountLabel(row)}</SheetTitle>
        <SheetDescription>{row.account?.customerName}</SheetDescription>
      </SheetHeader>
      <div className="grid gap-3 px-4 pb-6">
        <div className="rounded-lg bg-muted p-3 text-sm">
          <Badge variant={RECOMMENDATION_TONES[row.recommendation]}>{row.recommendationLabel}</Badge>
          <p className="mt-2">{RECOMMENDATION_HELP[row.recommendation]}</p>
        </div>
        <dl>
          <Fact label="Disconnected">
            {when(row.occurredAt)} by {actor} ({row.source})
            <div className="text-muted-foreground">{row.reason}</div>
          </Fact>
          <Fact label="Work order">
            {row.workOrder ? (
              <Link href={`/work-orders/${row.workOrder.id}`} className="text-primary hover:underline">
                {row.workOrder.code ?? "Open the job"}
              </Link>
            ) : (
              "None linked"
            )}
          </Fact>
          <Fact label="Final dial">
            {row.dial ?? "None recorded"}
            {frame.checked.metering ? (
              <div className="text-muted-foreground">Reading: {row.reading ? (row.reading.status === "accepted" ? "accepted" : "refused or awaiting approval") : "none in the meter register"}</div>
            ) : (
              <div className="text-muted-foreground">Metering is not licensed, so the reading was not checked.</div>
            )}
          </Fact>
          <Fact label="Final bill">
            {row.bill ? (
              <>
                {row.bill.number} for <MoneyText value={{ amountMinor: row.bill.total, currency: frame.currency }} locale={frame.locale} /> on {when(row.bill.issuedAt)}
                {row.bill.reversed ? " (voided)" : ""}
              </>
            ) : row.pending ? (
              <>
                {row.pending.status}: {REVIEW_REASON_LABELS[row.pending.reason as ReviewReason] ?? row.pending.reason}
                {row.pending.detail && <div className="text-muted-foreground">{row.pending.detail}</div>}
                {row.pending.closedNote && <div className="text-muted-foreground">Closed: {row.pending.closedNote}</div>}
                <div>
                  <Link href="/exceptions/queue?type=FINAL_BILL_PENDING" className="text-primary hover:underline">
                    Its entry in the exception queue
                  </Link>
                </div>
              </>
            ) : (
              "None"
            )}
          </Fact>
          <Fact label="Arrears">
            Owes <MoneyText value={{ amountMinor: row.arrears.balance, currency: frame.currency }} locale={frame.locale} />, of which overdue <MoneyText value={{ amountMinor: row.arrears.overdue, currency: frame.currency }} locale={frame.locale} />
          </Fact>
          <Fact label="Disputes and claims">
            {row.flags.openDisputes.length === 0 && !row.flags.openDisagreement && !row.flags.pendingClaim ? (
              "None open"
            ) : (
              <ul className="grid gap-1">
                {row.flags.openDisputes.map((d) => (
                  <li key={d.id}>
                    Dispute{" "}
                    <Link href={`/collections/disputes/${d.id}`} className="text-primary hover:underline">
                      {d.reference}
                    </Link>
                  </li>
                ))}
                {row.flags.openDisagreement && (
                  <li>
                    Reading disagreement:{" "}
                    <Link href="/metering/disagreements" className="text-primary hover:underline">
                      open the list
                    </Link>
                  </li>
                )}
                {row.flags.pendingClaim && (
                  <li>
                    Payment claim:{" "}
                    <Link href="/payments/claims" className="text-primary hover:underline">
                      open the claims
                    </Link>
                  </li>
                )}
              </ul>
            )}
          </Fact>
          <Fact label="Meter">
            {row.meter === null ? (
              "Inventory is not licensed, so the meter was not checked."
            ) : (
              <ul className="grid gap-1">
                <li>{row.meter.removed ? `Taken off: ${row.meter.removed.serial} on ${when(row.meter.removed.removedAt)} (now ${row.meter.removed.status.replace("_", " ")})` : "No removal recorded since the disconnection"}</li>
                {row.meter.stillInstalled && (
                  <li>
                    Still installed:{" "}
                    <Link href={`/inventory/serials/${encodeURIComponent(row.meter.stillInstalled)}`} className="text-primary hover:underline">
                      {row.meter.stillInstalled}
                    </Link>
                  </li>
                )}
                {row.meter.consistencyOpen && (
                  <li>
                    The nightly meter check has an open finding.{" "}
                    <Link href="/exceptions/queue?type=METER_CONSISTENCY" className="text-primary hover:underline">
                      See it
                    </Link>
                  </li>
                )}
              </ul>
            )}
          </Fact>
          <Fact label="Reconnected">
            {row.reconnected ? (
              <>
                {when(row.reconnected.at)}
                {row.reconnected.case ? (
                  <div>
                    Dial found {row.reconnected.foundDial ?? "?"} against {row.reconnected.finalDial ?? "?"} at disconnection: suspected illegal consumption,{" "}
                    <Link href={`/billing/cases/${row.reconnected.case.id}`} className="text-primary hover:underline">
                      case ({row.reconnected.case.status})
                    </Link>
                  </div>
                ) : null}
              </>
            ) : (
              "Not since"
            )}
          </Fact>
        </dl>
      </div>
    </>
  );
}

/** Issues the final bill with the stored dial, or a corrected one (the dial is then read again by Billing). */
function IssueDialog({ row }: { row: ReviewRow }) {
  const [dial, setDial] = useState("");
  const [rollover, setRollover] = useState(false);
  const id = row.pending!.id;
  return (
    <ActionDialog
      label="Issue"
      icon={<FileCheckIcon />}
      variant="outline"
      title={`Issue the final bill for ${accountLabel(row)}`}
      description={row.dial === null ? "No dial was recorded. Enter the final dial reading to bill." : `The crew read ${row.dial}. Leave the dial empty to bill that, or enter a corrected dial.`}
      submitLabel="Issue final bill"
      success="Final bill issued"
      canSubmit={row.dial !== null || dial.trim() !== ""}
      onOpen={() => {
        setDial("");
        setRollover(false);
      }}
      onSubmit={async () => {
        const result = await issueFinalAction({ id, dial, rollover });
        if (result.error === null && !result.data.replayed && result.data.documentId === null) {
          return { error: "No final bill was created: Billing has no reading history for this account, so the item was closed as skipped." } as const;
        }
        return result;
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor={`dial-${id}`}>{row.dial === null ? "Final dial" : "Corrected dial (optional)"}</Label>
        <Input id={`dial-${id}`} inputMode="numeric" value={dial} onChange={(e) => setDial(e.target.value)} />
        <div className="flex items-center gap-2">
          <Checkbox id={`roll-${id}`} checked={rollover} onCheckedChange={(v) => setRollover(v === true)} />
          <Label htmlFor={`roll-${id}`}>The dial went round past its last digit (rollover)</Label>
        </div>
      </div>
    </ActionDialog>
  );
}

/** Closes the item with no final bill. The reason is kept with it. */
function SkipDialog({ row }: { row: ReviewRow }) {
  const [reason, setReason] = useState("");
  const id = row.pending!.id;
  return (
    <ActionDialog
      label="Skip"
      icon={<SkipForwardIcon />}
      variant="ghost"
      title={`Skip the final bill for ${accountLabel(row)}`}
      description="Closes the item without a final bill. An account that is terminated later still needs one."
      submitLabel="Skip final bill"
      success="Final bill skipped"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => skipFinalAction({ id, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`skip-${id}`}>Why it is not being billed</Label>
        <Textarea id={`skip-${id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} rows={3} />
      </div>
    </ActionDialog>
  );
}
