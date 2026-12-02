"use client";

import { money } from "@flowless/shared-types";
import { CheckIcon, UndoIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { MoneyText } from "@/components/money-text";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { ApprovalRow, ApprovalView } from "@/data/approvals";
import { formatWhen } from "@/lib/dates";
import { approveAction, rejectAction, withdrawAction } from "./actions";

const statusTone = { pending: "warning", approved: "success", rejected: "destructive", cancelled: "outline" } as const;
const statusText = { pending: "Pending", approved: "Approved", rejected: "Rejected", cancelled: "Withdrawn" } as const;

const EMPTY: Record<ApprovalView, string> = {
  to_decide: "Nothing is waiting for your decision.",
  open: "No open requests that involve you.",
  closed: "Nothing has been decided yet.",
};

export function ApprovalsList({ rows, view, filtered, currency, locale, timeZone }: { rows: ApprovalRow[]; view: ApprovalView; filtered: boolean; currency: string; locale: string; timeZone: string }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Request</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Asked by</TableHead>
            <TableHead>Asked on</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Waiting for</TableHead>
            <TableHead>
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                {filtered ? "No request matches those filters." : EMPTY[view]}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="max-w-80 whitespace-normal">
                  <p className="font-medium">{r.title}</p>
                  {(r.reasonLabel || r.note) && (
                    <p className="text-xs text-muted-foreground">
                      {r.reasonLabel && <span className="font-medium">{r.reasonLabel}. </span>}
                      {r.note}
                    </p>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{r.kindLabel}</TableCell>
                <TableCell className="whitespace-nowrap">{r.requester}</TableCell>
                <TableCell className="whitespace-nowrap tabular text-muted-foreground">{formatWhen(r.requestedAt, locale, timeZone)}</TableCell>
                <TableCell className="text-right">{r.amount !== null ? <MoneyText value={money(r.amount, currency)} locale={locale} className="font-semibold" /> : <span className="text-muted-foreground">-</span>}</TableCell>
                <TableCell className="space-x-1 whitespace-nowrap">
                  <Badge variant={statusTone[r.status]}>{statusText[r.status]}</Badge>
                  {r.overdue && <Badge variant="destructive">Overdue</Badge>}
                  {r.escalated && <Badge variant="warning">Escalated</Badge>}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {r.status === "pending" && r.waitingFor ? (
                    <>
                      {r.waitingFor}
                      {r.levels.length > 1 ? ` (level ${r.level + 1} of ${r.levels.length})` : ""}
                      {r.dueAt ? `, due ${formatWhen(r.dueAt, locale, timeZone)}` : ""}
                    </>
                  ) : (
                    "-"
                  )}
                </TableCell>
                <TableCell>
                  {(r.canDecide || r.canCancel) && (
                    <div className="flex flex-wrap justify-end gap-2">
                      {r.canDecide && <Decide id={r.id} approve />}
                      {r.canDecide && <Decide id={r.id} approve={false} />}
                      {r.canCancel && <Withdraw id={r.id} />}
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function Decide({ id, approve }: { id: string; approve: boolean }) {
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label={approve ? "Approve" : "Reject"}
      icon={approve ? <CheckIcon /> : <XIcon />}
      variant={approve ? "default" : "outline"}
      title={approve ? "Approve this request" : "Reject this request"}
      description={approve ? "Your decision is recorded against your name." : "The requester is told why."}
      submitLabel={approve ? "Approve" : "Reject"}
      success={approve ? "Approved" : "Rejected"}
      onOpen={() => setNote("")}
      canSubmit={approve || note.trim() !== ""}
      onSubmit={async () => ({ error: (approve ? await approveAction(id, note) : await rejectAction(id, note.trim())).error })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`decide-${id}-${approve ? "a" : "r"}`}>{approve ? "Note (optional)" : "Why"}</Label>
        <Textarea id={`decide-${id}-${approve ? "a" : "r"}`} value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={2000} required={!approve} />
      </div>
    </ActionDialog>
  );
}

function Withdraw({ id }: { id: string }) {
  return (
    <ActionDialog
      label="Withdraw"
      icon={<UndoIcon />}
      variant="ghost"
      title="Withdraw this request"
      description="The request is closed without a decision."
      submitLabel="Withdraw"
      success="Request withdrawn"
      onSubmit={async () => ({ error: (await withdrawAction(id)).error })}
    />
  );
}
