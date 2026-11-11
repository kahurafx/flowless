"use client";

import { ScaleIcon, UndoIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { signedAmountText } from "@/lib/migration-view";
import { acceptVarianceAction, reverseVarianceAction, signOffAction } from "../actions";
import { formatMoney } from "@flowless/shared-types";

/**
 * Q-06: accept the difference as an explicit legacy-variance line. The reviewer confirms the figure they looked at
 * (a changed ledger is refused rather than posted silently) and must say why; the key is minted per opening so a
 * retried submit replays.
 */
export function AcceptVarianceDialog({ accountId, accountNumber, computed, legacy, difference, currency, locale }: { accountId: string; accountNumber: string; computed: bigint; legacy: bigint; difference: bigint; currency: string; locale: string }) {
  const [key, setKey] = useState("");
  const [expected, setExpected] = useState("");
  const [reason, setReason] = useState("");
  const money = (n: bigint) => formatMoney({ amountMinor: n, currency }, locale);
  return (
    <ActionDialog
      label="Accept"
      icon={<ScaleIcon />}
      title={`Accept the variance on ${accountNumber}`}
      description={`Flowless computes ${money(computed)}; the legacy closing balance is ${money(legacy)}. Accepting posts the difference of ${money(difference)} as one legacy-variance line dated at the cutover. It can be reversed later.`}
      submitLabel="Accept variance"
      success="Variance accepted"
      canSubmit={reason.trim().length >= 5 && expected.trim() !== ""}
      onOpen={() => {
        setKey(crypto.randomUUID());
        setExpected(signedAmountText(difference, currency));
        setReason("");
      }}
      onSubmit={() => acceptVarianceAction({ key, accountId, reason, expectedText: expected })}
    >
      <div className="grid gap-2">
        <Label htmlFor="expected-difference">Difference you reviewed</Label>
        <Input id="expected-difference" value={expected} onChange={(e) => setExpected(e.target.value)} inputMode="decimal" className="tabular" />
        <p className="text-xs text-muted-foreground">Legacy closing less computed closing. If the ledger has changed since you looked, this is refused instead of posting a different amount.</p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="variance-reason">Reason</Label>
        <Textarea id="variance-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
      </div>
    </ActionDialog>
  );
}

/** Undoes an accepted variance by a reversal entry; the difference returns and the account must be reconciled or accepted again. */
export function ReverseVarianceDialog({ varianceId, accountNumber }: { varianceId: string; accountNumber: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Reverse"
      icon={<UndoIcon />}
      variant="ghost"
      title={`Reverse the accepted variance on ${accountNumber}`}
      description="A reversal entry mirrors the variance line. Nothing is deleted."
      submitLabel="Reverse"
      success="Variance reversed"
      canSubmit={reason.trim().length >= 5}
      onOpen={() => setReason("")}
      onSubmit={() => reverseVarianceAction({ varianceId, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor="reverse-reason">Reason</Label>
        <Textarea id="reverse-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
      </div>
    </ActionDialog>
  );
}

/** Go-live sign-off of the accounts that are reconciled or carry an accepted variance. The API refuses any account that is not. */
export function SignOffDialog({ accountIds, batchId, unreconciled }: { accountIds: string[]; batchId?: string; unreconciled: number }) {
  return (
    <ActionDialog
      label={`Sign off ${accountIds.length}`}
      title="Sign off for go-live"
      description={`${accountIds.length} account${accountIds.length === 1 ? " is" : "s are"} reconciled or carry an accepted variance. Sign-off is recorded once per account.${unreconciled > 0 ? ` ${unreconciled} other account${unreconciled === 1 ? " is" : "s are"} not reconciled and stay${unreconciled === 1 ? "s" : ""} out.` : ""}`}
      submitLabel="Sign off"
      success="Signed off"
      canSubmit={accountIds.length > 0}
      onSubmit={() => signOffAction({ accountIds, ...(batchId ? { batchId } : {}) })}
    />
  );
}
