"use client";

import { HandCoinsIcon } from "lucide-react";
import { MANUAL_RECEIPT_CHANNELS } from "@flowless/shared-types";
import { useState } from "react";
import { useMintedId } from "@/components/accounts/reason-form";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PAYMENT_CHANNEL_LABELS } from "@/lib/payments-view";
import { recordReceiptAction } from "../actions";

/**
 * P-09: a cashier records cash, cheque or bulk money. The id is minted when the dialog opens, so a
 * retried submit replays. A large receipt comes back as waiting for approval and is not posted yet.
 */
export function RecordReceiptDialog({ currency, accountNumber = "" }: { currency: string; accountNumber?: string }) {
  const [id, mint] = useMintedId();
  const [channel, setChannel] = useState("cash");
  const [reference, setReference] = useState("");
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState(accountNumber);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  const [waiting, setWaiting] = useState(false);
  return (
    <ActionDialog
      label="Record a receipt"
      icon={<HandCoinsIcon />}
      variant="default"
      title="Record a manual receipt"
      description="For cash, cheques and bulk payments taken at the counter. A reference is required. Large receipts wait for an approval before they are posted."
      submitLabel="Record receipt"
      success={waiting ? "Receipt sent for approval" : "Receipt recorded"}
      onOpen={() => {
        mint();
        setReference("");
        setAmount("");
        setAccount(accountNumber);
        setName("");
        setPhone("");
        setNote("");
        setWaiting(false);
      }}
      canSubmit={reference.trim() !== "" && amount.trim() !== "" && account.trim() !== ""}
      onSubmit={async () => {
        const result = await recordReceiptAction({ id, channel, reference, amountText: amount, accountNumber: account, payerName: name, payerPhone: phone, note });
        if (result.error === null) setWaiting(result.data.pending);
        return { error: result.error };
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="rc-channel">Channel</Label>
        <FieldSelect id="rc-channel" value={channel} onChange={setChannel} options={MANUAL_RECEIPT_CHANNELS.map((c) => ({ value: c, label: PAYMENT_CHANNEL_LABELS[c] }))} placeholder="Choose" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="rc-ref">Reference</Label>
        <Input id="rc-ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Receipt book or cheque number" required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="rc-amount">Amount ({currency})</Label>
        <Input id="rc-amount" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="1250.00" required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="rc-account">Account number</Label>
        <Input id="rc-account" value={account} onChange={(e) => setAccount(e.target.value)} required />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-2">
          <Label htmlFor="rc-name">Payer name (optional)</Label>
          <Input id="rc-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="rc-phone">Payer phone (optional)</Label>
          <Input id="rc-phone" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" />
        </div>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="rc-note">Note (optional)</Label>
        <Textarea id="rc-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} />
      </div>
    </ActionDialog>
  );
}
