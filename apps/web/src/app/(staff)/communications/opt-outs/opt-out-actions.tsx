"use client";

import { PlusIcon, UndoIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addOptOutAction, liftOptOutAction } from "../actions";

export function AddOptOutDialog() {
  const [address, setAddress] = useState("");
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Add an opt-out"
      icon={<PlusIcon />}
      variant="default"
      title="Record an opt-out"
      description="Use this when a customer asks, by phone or in person, not to be messaged. Messages to this number stop at once."
      submitLabel="Opt out"
      success="Opt-out recorded"
      canSubmit={address.trim() !== ""}
      onOpen={() => {
        setAddress("");
        setReason("");
      }}
      onSubmit={() => addOptOutAction({ address, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor="oo-address">Phone number</Label>
        <Input id="oo-address" value={address} onChange={(e) => setAddress(e.target.value)} inputMode="tel" className="max-w-xs" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="oo-reason">Reason (optional)</Label>
        <Input id="oo-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
      </div>
    </ActionDialog>
  );
}

export function LiftOptOutButton({ address }: { address: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await liftOptOutAction(address);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Opt-out lifted");
            router.refresh();
          }
        })
      }
    >
      <UndoIcon />
      Lift
    </Button>
  );
}
