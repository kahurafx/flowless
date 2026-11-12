"use client";

import { CheckIcon, RefreshCwIcon, UserCheckIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { acceptConsequence } from "@/lib/portal-view";
import { acceptCustomerAction, confirmStaffAction, requestRereadAction } from "./actions";

function Reason({ id, value, onChange, label = "Reason (the customer is told it, and it is kept in the audit log)" }: { id: string; value: string; onChange: (v: string) => void; label?: string }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} maxLength={500} />
    </div>
  );
}

export function ConfirmStaffDialog({ id, reference }: { id: string; reference: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Keep the reader's reading"
      icon={<CheckIcon />}
      title={`Keep the reader's reading (${reference})`}
      description="The reader's reading stands for billing. The customer's reading stays on record, marked reviewed, and is never billed. The customer is told the outcome."
      submitLabel="Keep the reader's reading"
      success="Case resolved: the reader's reading stands"
      canSubmit={reason.trim().length >= 3}
      onOpen={() => setReason("")}
      onSubmit={() => confirmStaffAction({ id, reason })}
    >
      <Reason id="confirm-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

export function AcceptCustomerDialog({ id, reference, billed, invoiceNumber }: { id: string; reference: string; billed: boolean; invoiceNumber: string | null }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Accept the customer's reading"
      icon={<UserCheckIcon />}
      title={`Accept the customer's reading (${reference})`}
      description={acceptConsequence(billed, invoiceNumber)}
      submitLabel="Accept the customer's reading"
      success={billed ? "Accepted. A billing correction is now needed" : "Accepted: the customer's reading replaces the reader's"}
      canSubmit={reason.trim().length >= 3}
      onOpen={() => setReason("")}
      onSubmit={() => acceptCustomerAction({ id, reason })}
    >
      <Reason id="accept-reason" value={reason} onChange={setReason} label="Reason (required; the customer is told it, and it is kept in the audit log)" />
    </ActionDialog>
  );
}

export function RereadDialog({ id, reference, people }: { id: string; reference: string; people: { id: string; name: string }[] }) {
  const [reason, setReason] = useState("");
  const [owner, setOwner] = useState("");
  return (
    <ActionDialog
      label="Ask for a re-read"
      icon={<RefreshCwIcon />}
      title={`Ask for a re-read (${reference})`}
      description="Raises an exception for the reader (or the person you choose) to read the meter again. The case stays open until you decide."
      submitLabel="Ask for a re-read"
      success="Re-read requested"
      canSubmit={reason.trim().length >= 3}
      onOpen={() => {
        setReason("");
        setOwner("");
      }}
      onSubmit={() => requestRereadAction({ id, reason, assignToUserId: owner })}
    >
      <Reason id="reread-reason" value={reason} onChange={setReason} label="What should they check?" />
      <div className="grid gap-2">
        <Label htmlFor="reread-owner">Who</Label>
        <FieldSelect id="reread-owner" value={owner} onChange={setOwner} options={people.map((p) => ({ value: p.id, label: p.name }))} placeholder="The reader who took the reading" none="The reader who took the reading" />
      </div>
    </ActionDialog>
  );
}
