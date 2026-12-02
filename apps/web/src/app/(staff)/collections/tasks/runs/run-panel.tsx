"use client";

import { EyeIcon, PlayIcon } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { MoneyText } from "@/components/money-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { STAGE_ACTION_LABELS } from "@/lib/collection-tasks-view";
import { evaluateRunAction, previewRunAction } from "../actions";
import { ACCOUNT_UNAVAILABLE } from "@/lib/account-label";

type Outcome = Extract<Awaited<ReturnType<typeof previewRunAction>>, { error: null }>["data"];

const DISPOSITION: Record<string, string> = { create: "A task would be raised", open: "Task already open", wait: "Waiting out the repeat period" };

/**
 * D-01: preview what the stages would do on a day (nothing is written) or run them now. Running twice raises
 * nothing twice: an open task for the account and stage is kept.
 */
export function RunPanel({ canRun, today, currency, locale }: { canRun: boolean; today: string; currency: string; locale: string }) {
  const [asOf, setAsOf] = useState("");
  const [result, setResult] = useState<{ dryRun: boolean; data: Outcome } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);

  const preview = () =>
    start(async () => {
      setError(null);
      setConfirming(false);
      const r = await previewRunAction(asOf);
      if (r.error !== null) return setError(r.error);
      setResult({ dryRun: true, data: r.data });
    });
  const run = () =>
    start(async () => {
      setError(null);
      setConfirming(false);
      const r = await evaluateRunAction(asOf);
      if (r.error !== null) return setError(r.error);
      setResult({ dryRun: false, data: r.data });
      toast.success("Run finished");
    });

  return (
    <section aria-labelledby="run-title" className="mb-6 rounded-xl border bg-card p-4">
      <h2 id="run-title" className="font-semibold">
        Preview or run the stages
      </h2>
      <p className="mt-1 max-w-prose text-sm text-muted-foreground">
        A preview shows what a run would do and writes nothing. A run raises the tasks, sends the notices and checks commitments, like the daily run (which is switched on in the settings). Leave the day empty for today.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="run-asof">Day (optional)</Label>
          <Input id="run-asof" type="date" max={today} value={asOf} onChange={(e) => setAsOf(e.target.value)} className="w-auto" />
        </div>
        <Button variant="outline" onClick={preview} disabled={pending}>
          <EyeIcon />
          Preview
        </Button>
        {canRun && !confirming && (
          <Button onClick={() => setConfirming(true)} disabled={pending}>
            <PlayIcon />
            Run now
          </Button>
        )}
        {canRun && confirming && (
          <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Confirm the run">
            <span className="text-sm">This sends notices and raises tasks. Run it?</span>
            <Button onClick={run} disabled={pending}>
              Yes, run now
            </Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Not now
            </Button>
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <div aria-live="polite">
        {result && (
          <div className="mt-4 grid gap-3">
            <h3 className="font-medium">
              {result.dryRun ? "Preview" : "Run finished"} for {result.data.asOf}
              {result.dryRun && <Badge variant="outline" className="ml-2">Nothing was written</Badge>}
            </h3>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              {(
                [
                  ["Accounts with arrears", result.data.accountsWithArrears],
                  ["Accounts at a stage", result.data.accountsAtStage],
                  [result.dryRun ? "Tasks to raise" : "Tasks raised", result.data.created],
                  ["Already open", result.data.alreadyOpen],
                  ["Waiting to repeat", result.data.waiting],
                  ["Replaced by a later stage", result.data.superseded],
                  ["Cleared (arrears gone)", result.data.cleared],
                  ...(result.dryRun ? [] : [["Notices sent", result.data.noticesSent] as const, ["Notices held", result.data.noticesHeld] as const]),
                ] as const
              ).map(([label, n]) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="text-lg font-semibold tabular-nums">{n}</dd>
                </div>
              ))}
            </dl>
            {!result.dryRun && result.data.noticesHeld > 0 && (
              <p className="text-sm text-warning">
                {result.data.noticesHeld} notice{result.data.noticesHeld === 1 ? "" : "s"} could not be sent (no usable phone, or Communications is not available). Those tasks stay open on the{" "}
                <Link href="/collections/tasks" className="underline">
                  task list
                </Link>{" "}
                for the office.
              </p>
            )}
            <p className="text-sm text-muted-foreground">
              Commitments checked: {result.data.commitments.checked}, defaulted {result.data.commitments.defaulted}, completed {result.data.commitments.completed}.
              {result.dryRun && " (A preview does not check them.)"}
            </p>
            {result.data.hits.length > 0 && (
              <div className="overflow-x-auto rounded-lg border">
                <Table>
                  <caption className="sr-only">Accounts the stages reach{result.data.hits.length >= 500 ? " (first 500)" : ""}</caption>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead scope="col">Account</TableHead>
                      <TableHead scope="col">Stage</TableHead>
                      <TableHead scope="col">Action</TableHead>
                      <TableHead scope="col" className="text-right">
                        Overdue
                      </TableHead>
                      <TableHead scope="col" className="text-right">
                        Days
                      </TableHead>
                      <TableHead scope="col">What happens</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.data.hits.map((h) => (
                      <TableRow key={`${h.accountId}-${h.stageKey}`}>
                        <TableCell className="text-sm">{result.data.labels[h.accountId] ?? <span className="text-muted-foreground">{ACCOUNT_UNAVAILABLE}</span>}</TableCell>
                        <TableCell>{h.stageName}</TableCell>
                        <TableCell>{STAGE_ACTION_LABELS[h.action]}</TableCell>
                        <TableCell className="text-right">
                          <MoneyText value={{ amountMinor: h.overdue, currency }} locale={locale} />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{h.daysOverdue}</TableCell>
                        <TableCell>
                          {DISPOSITION[h.disposition] ?? h.disposition}
                          {h.includesImported && <span className="block text-xs text-muted-foreground">Includes imported balances</span>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {result.data.hits.length >= 500 && <p className="text-xs text-muted-foreground">The list shows the first 500 accounts; the counts above are for all of them.</p>}
          </div>
        )}
      </div>
    </section>
  );
}
