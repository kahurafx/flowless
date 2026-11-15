"use client";

import { BanIcon, ClipboardPlusIcon } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { AccountLink } from "@/components/collections/badges";
import { MoneyText } from "@/components/money-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { EXCLUSION_REASON_LABELS, RAISE_STATUS_LABELS, type RaiseStatus } from "@/lib/collection-tasks-view";
import { formatDay } from "@/lib/billing-view";
import { raiseJobsAction, recordDisconnectionAction } from "./actions";

export interface EligibleRow {
  taskId: string;
  accountNumber: string | null;
  customerName: string | null;
  stageKey: string;
  overdueAmount: bigint;
  daysOverdue: number;
  oldestDueOn: string;
  includesImported: boolean;
  assignee: string | null;
}

type Item = { taskId: string; status: RaiseStatus; workOrderId?: string | undefined; workOrderCode?: string | undefined; reasons?: { reason: string; detail: string }[] | undefined };

/**
 * D-03: accounts that may be disconnected. Select some and raise field jobs (Work Orders), or record a
 * disconnection the office carried out itself. Exclusions and arrears are checked again at the moment of raising.
 */
export function EligibleTable({ rows, currency, locale, canManage, canRecord, workOrders }: { rows: EligibleRow[]; currency: string; locale: string; canManage: boolean; canRecord: boolean; workOrders: boolean }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const label = (taskId: string) => {
    const r = rows.find((x) => x.taskId === taskId);
    return r?.accountNumber ?? taskId.slice(0, 8);
  };
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const allChosen = rows.length > 0 && chosen.length === rows.length;
  const select = canManage && (workOrders || canRecord);

  const raise = () =>
    start(async () => {
      setError(null);
      const result = await raiseJobsAction({ taskIds: chosen });
      if (result.error !== null) return setError(result.error);
      setItems(result.data as Item[]);
      setChosen([]);
    });

  return (
    <>
      {canManage && workOrders && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Button onClick={raise} disabled={pending || chosen.length === 0}>
            <ClipboardPlusIcon />
            Raise disconnection jobs ({chosen.length})
          </Button>
          <span className="text-xs text-muted-foreground">Up to 200 at a time. Each account is checked again first; one that now has a reason to stay connected is skipped and says why.</span>
        </div>
      )}
      <div aria-live="polite">
        {error && (
          <p role="alert" className="mb-3 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
            {error}
          </p>
        )}
        {items && (
          <section aria-labelledby="raise-result" className="mb-4 rounded-xl border bg-card p-3">
            <h3 id="raise-result" className="mb-2 text-sm font-medium">
              Result
            </h3>
            <ul className="grid gap-1 text-sm">
              {items.map((i) => (
                <li key={i.taskId}>
                  <span className="font-medium">{label(i.taskId)}</span>: {RAISE_STATUS_LABELS[i.status]}
                  {i.workOrderCode && (
                    <>
                      {" "}
                      (job{" "}
                      {i.workOrderId ? (
                        <Link href={`/work-orders/${i.workOrderId}`} className="text-primary hover:underline">
                          {i.workOrderCode}
                        </Link>
                      ) : (
                        i.workOrderCode
                      )}
                      )
                    </>
                  )}
                  {i.reasons && i.reasons.length > 0 && <span className="text-muted-foreground"> - {i.reasons.map((r) => EXCLUSION_REASON_LABELS[r.reason as keyof typeof EXCLUSION_REASON_LABELS] ?? r.detail).join(", ")}</span>}
                  {i.status === "excluded" && (!i.reasons || i.reasons.length === 0) && <span className="text-muted-foreground"> - the arrears have been paid</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <caption className="sr-only">Accounts that may be disconnected</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {select && workOrders && (
                <TableHead scope="col" className="w-10">
                  <Checkbox aria-label="Select all accounts on this page" checked={allChosen} onCheckedChange={() => setChosen(allChosen ? [] : rows.map((r) => r.taskId))} />
                </TableHead>
              )}
              <TableHead scope="col">Account</TableHead>
              <TableHead scope="col">Stage</TableHead>
              <TableHead scope="col" className="text-right">
                Overdue
              </TableHead>
              <TableHead scope="col" className="text-right">
                Days overdue
              </TableHead>
              <TableHead scope="col">Oldest due</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No account is waiting to be disconnected.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => (
                <TableRow key={r.taskId}>
                  {select && workOrders && (
                    <TableCell>
                      <Checkbox aria-label={`Select account ${r.accountNumber ?? r.taskId.slice(0, 8)}`} checked={chosen.includes(r.taskId)} onCheckedChange={() => toggle(r.taskId)} />
                    </TableCell>
                  )}
                  <TableCell>
                    <AccountLink number={r.accountNumber} name={r.customerName} />
                  </TableCell>
                  <TableCell>
                    <Link href={`/collections/tasks/${r.taskId}`} className="text-primary hover:underline">
                      {r.stageKey}
                    </Link>
                    {r.includesImported && (
                      <Badge variant="outline" className="ml-1">
                        Includes imported
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <MoneyText value={{ amountMinor: r.overdueAmount, currency }} locale={locale} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{r.daysOverdue}</TableCell>
                  <TableCell className="whitespace-nowrap">{formatDay(r.oldestDueOn, locale)}</TableCell>
                  <TableCell className="text-right">{canManage && canRecord && <RecordDialog taskId={r.taskId} account={r.accountNumber ?? r.taskId.slice(0, 8)} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

/** The office confirms it disconnected the account itself. Accounts' disconnect command runs at once. */
function RecordDialog({ taskId, account }: { taskId: string; account: string }) {
  const [reason, setReason] = useState("");
  const [id, setId] = useState("");
  const [dial, setDial] = useState("");
  const [rollover, setRollover] = useState(false);
  return (
    <ActionDialog
      label="Record disconnection"
      icon={<BanIcon />}
      variant="outline"
      title={`Record the disconnection of ${account}`}
      description="Use this when the office disconnected the supply itself, or no visit is needed. It runs the account's disconnect command now, after checking the account may still be disconnected."
      submitLabel="Record disconnection"
      success="Disconnection recorded"
      canSubmit={reason.trim() !== ""}
      onOpen={() => {
        setId(crypto.randomUUID());
        setReason("");
        setDial("");
        setRollover(false);
      }}
      onSubmit={() => recordDisconnectionAction({ taskId, reason, id, dial, rollover })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`rec-${taskId}`}>Why the office is recording it</Label>
        <Textarea id={`rec-${taskId}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`dial-${taskId}`}>Final dial (metered accounts)</Label>
        <Input id={`dial-${taskId}`} value={dial} onChange={(e) => setDial(e.target.value)} inputMode="numeric" className="max-w-40" autoComplete="off" />
        <span className="text-xs text-muted-foreground">Bills the final reading with the disconnection. Left blank, the final bill waits in the pending queue for the office.</span>
        <div className="flex items-center gap-2">
          <Checkbox id={`roll-${taskId}`} checked={rollover} onCheckedChange={(v) => setRollover(v === true)} disabled={dial.trim() === ""} />
          <Label htmlFor={`roll-${taskId}`}>The dial went round (rolled over)</Label>
        </div>
      </div>
    </ActionDialog>
  );
}
