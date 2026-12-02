"use client";

import { BanIcon, CheckIcon, RotateCcwIcon, UserCheckIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RECEIPT_CANCELLATION_REASONS } from "@/lib/payments-view";
import { assignSuspenseAction, rejectSuspenseAction, requestCancellationAction, retryPostingAction, reversePaymentAction } from "./actions";

/** P-04: posting again after a failure. Idempotent, so a repeat never posts twice. */
export function RetryPostingButton({ paymentEventId }: { paymentEventId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await retryPostingAction(paymentEventId);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Posting run again");
            router.refresh();
          }
        })
      }
    >
      <RotateCcwIcon />
      Retry posting
    </Button>
  );
}

function ReasonBox({ id, value, onChange, label = "Reason" }: { id: string; value: string; onChange: (v: string) => void; label?: string }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={2} maxLength={500} required />
    </div>
  );
}

/** P-05: reverse a payment. A posted one is reversed in the ledger by a mirror entry; the reason is recorded. */
export function ReverseDialog({ paymentEventId, posted }: { paymentEventId: string; posted: boolean }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Reverse"
      icon={<BanIcon />}
      variant="destructive"
      title="Reverse this payment"
      description={posted ? "The posting is reversed with a mirror entry in the ledger; nothing is deleted." : "Nothing was posted, so the payment is only marked reversed."}
      submitLabel="Reverse payment"
      success="Payment reversed"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => reversePaymentAction({ paymentEventId, reason })}
    >
      <ReasonBox id="reverse-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

export interface Suggestion {
  number: string;
  customerName: string;
  basis: "phone" | "name";
}

/**
 * P-06: assign a suspense payment to an account staff choose. The candidates are only suggestions
 * (the payer's phone or name); nothing is applied until someone picks one and says why.
 */
export function AssignDialog({ paymentEventId, suggestions, accountNumber = "" }: { paymentEventId: string; suggestions: Suggestion[]; accountNumber?: string }) {
  const [number, setNumber] = useState(accountNumber);
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Assign to account"
      icon={<UserCheckIcon />}
      variant="default"
      title="Assign to an account"
      description="The payment is posted to the account you choose, oldest invoice first. Phone and name matches are suggestions only."
      submitLabel="Assign and post"
      success="Payment assigned"
      canSubmit={number.trim() !== "" && reason.trim() !== ""}
      onOpen={() => {
        setNumber(accountNumber);
        setReason("");
      }}
      onSubmit={() => assignSuspenseAction({ paymentEventId, accountNumber: number, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor="assign-number">Account number</Label>
        <Input id="assign-number" value={number} onChange={(e) => setNumber(e.target.value)} required />
        {suggestions.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Suggestions">
            {suggestions.map((s) => (
              <li key={s.number}>
                <Button type="button" size="sm" variant={number === s.number ? "secondary" : "outline"} onClick={() => setNumber(s.number)}>
                  {number === s.number && <CheckIcon />}
                  {s.number} · {s.customerName} <span className="text-muted-foreground">({s.basis === "phone" ? "same phone" : "similar name"})</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <ReasonBox id="assign-reason" value={reason} onChange={setReason} label="Why this account" />
    </ActionDialog>
  );
}

/** P-06: refuse an unmatched payment. Nothing was posted, so nothing is reversed in the ledger. */
export function RejectDialog({ paymentEventId }: { paymentEventId: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Reject"
      icon={<XIcon />}
      variant="outline"
      title="Reject this payment"
      description="The payment is marked reversed with your reason. It was never posted."
      submitLabel="Reject payment"
      success="Payment rejected"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => rejectSuspenseAction({ paymentEventId, reason })}
    >
      <ReasonBox id="reject-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

/** P-09: ask to cancel a receipt. The payment is reversed only after the approval is decided. */
export function CancelReceiptDialog({ paymentEventId, receiptNumber }: { paymentEventId: string; receiptNumber: string }) {
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Cancel receipt"
      icon={<BanIcon />}
      variant="outline"
      title={`Cancel receipt ${receiptNumber}`}
      description="This asks for an approval. The payment is reversed, and the receipt stays on record as cancelled, once it is approved."
      submitLabel="Ask for approval"
      success="Cancellation requested"
      canSubmit={code !== "" && note.trim() !== ""}
      onOpen={() => {
        setCode("");
        setNote("");
      }}
      onSubmit={() => requestCancellationAction({ paymentEventId, reasonCode: code, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="cancel-code">Reason</Label>
        <FieldSelect id="cancel-code" value={code} onChange={setCode} options={RECEIPT_CANCELLATION_REASONS} placeholder="Choose a reason" />
      </div>
      <ReasonBox id="cancel-note" value={note} onChange={setNote} label="Explain" />
    </ActionDialog>
  );
}
