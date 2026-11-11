"use client";

import { PlusIcon, ScaleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { reconcileWalletAction, topUpAction } from "../actions";

/** N-05: adds money to the wallet. The same reference twice changes nothing, so a retried submit is safe. */
export function TopUpDialog({ currency }: { currency: string }) {
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Top up"
      icon={<PlusIcon />}
      variant="default"
      title="Top up the SMS wallet"
      description="Record the payment you made to the SMS provider. The reference (M-Pesa code or bank slip) can be used once."
      submitLabel="Add to wallet"
      success="Wallet topped up"
      canSubmit={amount.trim() !== "" && reference.trim() !== ""}
      onOpen={() => {
        setAmount("");
        setReference("");
        setNote("");
      }}
      onSubmit={() => topUpAction({ amountText: amount, reference, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="topup-amount">Amount ({currency})</Label>
        <Input id="topup-amount" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="w-48" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="topup-ref">Reference</Label>
        <Input id="topup-ref" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="topup-note">Note (optional)</Label>
        <Input id="topup-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      </div>
    </ActionDialog>
  );
}

/** N-05: compares the ledger with what the provider reported charging. A difference over the tolerance becomes an exception. */
export function ReconcileButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await reconcileWalletAction();
          if (result.error !== null) return void toast.error(result.error);
          toast.success(result.data.differences > 0 ? "Reconciled: a difference was found; see the exception queue" : "Reconciled: the ledger agrees with the provider");
          router.refresh();
        })
      }
    >
      <ScaleIcon />
      Reconcile
    </Button>
  );
}
