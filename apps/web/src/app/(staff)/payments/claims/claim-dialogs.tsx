"use client";

import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirmClaimAction, recordClaimAction, rejectClaimAction } from "../actions";

function Reason({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>Reason</Label>
      <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={2} maxLength={500} required />
    </div>
  );
}

/** P-07: confirm a claim once the payment has arrived. An unmatched payment is assigned to the claimed account. */
export function ConfirmClaimDialog({ claimId }: { claimId: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Confirm"
      icon={<CheckIcon />}
      variant="default"
      title="Confirm this claim"
      description="The payment must have arrived. If it is unmatched it is posted to the claimed account; other claims on the same code are closed."
      submitLabel="Confirm claim"
      success="Claim confirmed"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => confirmClaimAction({ claimId, reason })}
    >
      <Reason id="confirm-claim-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

export function RejectClaimDialog({ claimId }: { claimId: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Reject"
      icon={<XIcon />}
      variant="outline"
      title="Reject this claim"
      description="The claim is closed with your reason. The payment, if any, is not touched."
      submitLabel="Reject claim"
      success="Claim rejected"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => rejectClaimAction({ claimId, reason })}
    >
      <Reason id="reject-claim-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

/** Staff record a claim for a caller. It never applies a payment on the caller's word alone. */
export function RecordClaimDialog({ accountNumber = "" }: { accountNumber?: string }) {
  const [code, setCode] = useState("");
  const [account, setAccount] = useState(accountNumber);
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Record a claim"
      icon={<PlusIcon />}
      variant="default"
      title="Record a claim"
      description="A caller says a transaction code is theirs. The payment is applied only if it has arrived unmatched and the account number the provider gave resolves to the claimed account; otherwise it waits here for review."
      submitLabel="Record claim"
      success="Claim recorded"
      canSubmit={code.trim() !== "" && account.trim() !== ""}
      onOpen={() => {
        setCode("");
        setAccount(accountNumber);
        setNote("");
      }}
      onSubmit={() => recordClaimAction({ transactionCode: code, accountNumber: account, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="claim-code">Transaction code</Label>
        <Input id="claim-code" value={code} onChange={(e) => setCode(e.target.value)} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="claim-account">Account number</Label>
        <Input id="claim-account" value={account} onChange={(e) => setAccount(e.target.value)} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="claim-note">Note (optional)</Label>
        <Textarea id="claim-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} />
      </div>
    </ActionDialog>
  );
}
