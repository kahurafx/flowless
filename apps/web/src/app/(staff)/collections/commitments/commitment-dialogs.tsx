"use client";

import { PlusIcon, RefreshCwIcon, Trash2Icon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { scheduleHint, splitEvenly, type InstallmentDraft } from "@/lib/collection-tasks-view";
import { amountText, parseAmount } from "@/lib/money-input";
import { cancelCommitmentAction, checkCommitmentsAction, createCommitmentAction } from "./actions";

export interface KindOption {
  key: string;
  label: string;
  maxInstallments: number;
  maxSpanDays: number;
}

/** D-02: a promise to pay, with a schedule that adds up to the total. The kind's limits come from the settings; the API checks them again. */
export function CreateCommitmentDialog({ kinds, graceDays, currency, today, accountNumber }: { kinds: KindOption[]; graceDays: number; currency: string; today: string; accountNumber?: string }) {
  const router = useRouter();
  const [id, setId] = useState("");
  const [account, setAccount] = useState(accountNumber ?? "");
  const [kindKey, setKindKey] = useState(kinds[0]?.key ?? "");
  const [total, setTotal] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [rows, setRows] = useState<InstallmentDraft[]>([{ dueOn: "", amount: "" }]);
  const [count, setCount] = useState("3");
  const [every, setEvery] = useState("14");
  const [note, setNote] = useState("");
  const kind = kinds.find((k) => k.key === kindKey);
  const single = !kind || kind.maxInstallments === 1;
  const totalMinor = parseAmount(total, currency);
  const parsedRows = single ? rows.slice(0, 1).map((r) => ({ dueOn: r.dueOn, amount: totalMinor })) : rows.map((r) => ({ dueOn: r.dueOn, amount: parseAmount(r.amount, currency) }));
  const hint = scheduleHint(totalMinor, parsedRows);
  const setRow = (i: number, patch: Partial<InstallmentDraft>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const split = () => {
    const n = Number(count);
    const gap = Number(every);
    const first = rows[0]?.dueOn || startsOn || today;
    if (totalMinor === null || !Number.isInteger(n) || n < 1 || !Number.isInteger(gap) || gap < 1) return;
    setRows(splitEvenly(totalMinor, Math.min(n, kind?.maxInstallments ?? n), first, gap).map((r) => ({ dueOn: r.dueOn, amount: amountText(r.amount, currency) })));
  };

  return (
    <ActionDialog
      label="New commitment"
      icon={<PlusIcon />}
      variant="default"
      title="Record a payment promise"
      description={`While it is kept the account stays off the disconnection list. An installment unpaid ${graceDays} day${graceDays === 1 ? "" : "s"} after its date defaults it. Payments of any kind since the start count.`}
      submitLabel="Record commitment"
      success="Commitment recorded"
      canSubmit={account.trim() !== "" && kind !== undefined && hint === null}
      onOpen={() => {
        setId(crypto.randomUUID());
        setAccount(accountNumber ?? "");
        setKindKey(kinds[0]?.key ?? "");
        setTotal("");
        setStartsOn("");
        setRows([{ dueOn: "", amount: "" }]);
        setNote("");
      }}
      onSubmit={async () => {
        const result = await createCommitmentAction({ id, accountNumber: account, kind: kindKey, total, startsOn, installments: parsedRows.map((r, i) => ({ dueOn: r.dueOn, amount: single ? total : (rows[i]?.amount ?? "") })), note });
        if (result.error === null) router.push(`/collections/commitments/${result.data.id}`);
        return { error: result.error };
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="cm-account">Account number</Label>
        <Input id="cm-account" value={account} onChange={(e) => setAccount(e.target.value)} className="max-w-56" autoComplete="off" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="cm-kind">Kind</Label>
        <FieldSelect id="cm-kind" value={kindKey} onChange={(v) => { setKindKey(v); setRows([{ dueOn: "", amount: "" }]); }} options={kinds.map((k) => ({ value: k.key, label: k.label }))} placeholder="Choose a kind" />
        {kind && (
          <span className="text-xs text-muted-foreground">
            {kind.maxInstallments === 1 ? "One payment" : `Up to ${kind.maxInstallments} installments`}, finished within {kind.maxSpanDays} days of the start.
          </span>
        )}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="cm-total">Total promised ({currency})</Label>
          <Input id="cm-total" value={total} onChange={(e) => setTotal(e.target.value)} inputMode="decimal" className="w-40" />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="cm-start">Starts on (optional)</Label>
          <Input id="cm-start" type="date" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} className="w-auto" />
        </div>
      </div>

      {single ? (
        <div className="grid gap-2">
          <Label htmlFor="cm-due">Promised date</Label>
          <Input id="cm-due" type="date" value={rows[0]?.dueOn ?? ""} onChange={(e) => setRow(0, { dueOn: e.target.value })} className="w-auto" />
        </div>
      ) : (
        <fieldset className="grid gap-3">
          <legend className="text-sm font-medium">Installments</legend>
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-1">
              <Label htmlFor="cm-count">How many</Label>
              <Input id="cm-count" value={count} onChange={(e) => setCount(e.target.value)} inputMode="numeric" className="w-16" />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="cm-every">Days apart</Label>
              <Input id="cm-every" value={every} onChange={(e) => setEvery(e.target.value)} inputMode="numeric" className="w-16" />
            </div>
            <Button type="button" variant="outline" size="sm" onClick={split} disabled={totalMinor === null}>
              Split evenly from the first date
            </Button>
          </div>
          <div className="grid max-h-[32vh] gap-2 overflow-y-auto pr-1">
            {rows.map((r, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2">
                <div className="grid gap-1">
                  <Label htmlFor={`cm-d-${i}`}>Date {i + 1}</Label>
                  <Input id={`cm-d-${i}`} type="date" value={r.dueOn} onChange={(e) => setRow(i, { dueOn: e.target.value })} className="w-auto" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`cm-a-${i}`}>Amount {i + 1}</Label>
                  <Input id={`cm-a-${i}`} value={r.amount} onChange={(e) => setRow(i, { amount: e.target.value })} inputMode="decimal" className="w-32" />
                </div>
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove installment ${i + 1}`} disabled={rows.length === 1} onClick={() => setRows((all) => all.filter((_, j) => j !== i))}>
                  <Trash2Icon />
                </Button>
              </div>
            ))}
          </div>
          <div>
            <Button type="button" variant="outline" size="sm" disabled={rows.length >= (kind?.maxInstallments ?? 1)} onClick={() => setRows((all) => [...all, { dueOn: "", amount: "" }])}>
              <PlusIcon />
              Add an installment
            </Button>
          </div>
        </fieldset>
      )}
      {hint && total !== "" && (
        <p role="status" className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      <div className="grid gap-2">
        <Label htmlFor="cm-note">Note (optional)</Label>
        <Textarea id="cm-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} />
      </div>
    </ActionDialog>
  );
}

/** D-02: a promise withdrawn by staff. It is final; the customer can make a new one. */
export function CancelCommitmentDialog({ id }: { id: string }) {
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Withdraw commitment"
      icon={<XIcon />}
      variant="destructive"
      title="Withdraw this commitment"
      description="Use this when the customer retracted it or it was entered by mistake. The account can go back on the disconnection list. A reason is required."
      submitLabel="Withdraw commitment"
      success="Commitment withdrawn"
      canSubmit={note.trim() !== ""}
      onOpen={() => setNote("")}
      onSubmit={() => cancelCommitmentAction({ id, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="cm-cancel">Reason</Label>
        <Textarea id="cm-cancel" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} />
      </div>
    </ActionDialog>
  );
}

/** Runs the daily check now and says what it found. */
export function CheckCommitmentsButton() {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await checkCommitmentsAction();
          if (result.error !== null) toast.error(result.error);
          else toast.success(`Checked ${result.data.checked}: ${result.data.defaulted} defaulted, ${result.data.completed} completed`);
        })
      }
    >
      <RefreshCwIcon />
      Check now
    </Button>
  );
}
