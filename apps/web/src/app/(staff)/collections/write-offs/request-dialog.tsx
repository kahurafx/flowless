"use client";

import { WRITE_OFF_KINDS, type WriteOffKind } from "@flowless/shared-types";
import { HandCoinsIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { WRITE_OFF_KIND_LABELS, writeOffFromForm } from "@/lib/collections-money-view";
import { amountText } from "@/lib/money-input";
import { requestWriteOffAction, retryWriteOffPostAction } from "./actions";

export interface Reason {
  code: string;
  label: string;
  kinds: readonly string[];
  maxAmount: string | undefined;
}

/** Asks for approval to write off a balance or waive penalty charges. The id is minted per opening, so a retried submit replays. */
export function RequestDialog({
  accountId,
  position,
  reasons,
  currency,
  canWriteOff,
}: {
  accountId: string;
  position: { balance: bigint; waivablePenalty: bigint };
  reasons: Reason[];
  currency: string;
  canWriteOff: boolean;
}) {
  const [id, setId] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState<WriteOffKind>("write_off");
  const [amount, setAmount] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [note, setNote] = useState("");
  const ceiling = kind === "write_off" ? position.balance : position.waivablePenalty;
  const built = writeOffFromForm({ kind, amount, reasonCode, note }, { currency, position, reasons });
  const showProblems = amount.trim() !== "" && !built.ok;
  const kindReasons = reasons.filter((r) => r.kinds.includes(kind));
  return (
    <ActionDialog
      label="Request a write-off or waiver"
      icon={<HandCoinsIcon />}
      variant="default"
      title="Request a write-off or penalty waiver"
      description={`Needs approval before anything is posted. ${canWriteOff ? "" : "A second level may need a colleague with the write-off permission."}`}
      submitLabel="Ask for approval"
      success="Sent for approval"
      canSubmit={built.ok}
      onOpen={() => {
        setId(crypto.randomUUID());
        setKind("write_off");
        setAmount("");
        setReasonCode("");
        setNote("");
      }}
      onSubmit={() => requestWriteOffAction({ id, accountId, kind, amount, reasonCode, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="wo-kind">Kind</Label>
        <FieldSelect
          id="wo-kind"
          value={kind}
          onChange={(v) => {
            setKind(WRITE_OFF_KINDS.find((k) => k === v) ?? "write_off");
            setReasonCode("");
          }}
          options={WRITE_OFF_KINDS.map((k) => ({ value: k, label: WRITE_OFF_KIND_LABELS[k] }))}
          placeholder="Choose"
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="wo-amount">Amount ({currency})</Label>
        <Input id="wo-amount" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="w-44" aria-describedby="wo-ceiling" />
        <span id="wo-ceiling" className="text-xs text-muted-foreground">
          {kind === "write_off" ? "Up to the balance owing: " : "Up to the penalty charges standing: "}
          {amountText(ceiling > 0n ? ceiling : 0n, currency)} {currency}. If the customer pays before approval, only the smaller amount is posted.
        </span>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="wo-reason">Reason</Label>
        <FieldSelect id="wo-reason" value={reasonCode} onChange={setReasonCode} options={kindReasons.map((r) => ({ value: r.code, label: r.label }))} placeholder="Choose a reason" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="wo-note">Why</Label>
        <Textarea id="wo-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={2000} />
      </div>
      {showProblems && !built.ok && (
        <p className="text-xs text-destructive" aria-live="polite">
          {built.problems.join(". ")}
        </p>
      )}
    </ActionDialog>
  );
}

export function RetryPostDialog({ id }: { id: string }) {
  return (
    <ActionDialog
      label="Post again"
      icon={<RotateCwIcon />}
      variant="outline"
      title="Post the approved request again"
      description="The request is approved but nothing was posted. Fix the cause shown in the exception first (a missing invoice type, for example), then try again."
      submitLabel="Try again"
      success="Posting attempted"
      onSubmit={async () => {
        const result = await retryWriteOffPostAction(id);
        if (result.error !== null) return { error: result.error };
        if (result.data.outcome === "failed") return { error: result.data.reason ?? "It could not be posted" };
        return { error: null };
      }}
    />
  );
}
