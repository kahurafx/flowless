"use client";

import { CheckIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { acceptDiscrepancyAction } from "../../actions";

/** P-08: accept a provider-side discrepancy with a reason. Ledger discrepancies are repaired, never accepted. */
export function AcceptDialog({ day, itemKey, label }: { day: string; itemKey: string; label: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Accept"
      icon={<CheckIcon />}
      variant="outline"
      title={`Accept: ${label}`}
      description="The difference is recorded as accepted with your reason and its exception resolves. A re-run will not raise it again."
      submitLabel="Accept difference"
      success="Difference accepted"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => acceptDiscrepancyAction({ day, itemKey, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor="accept-reason">Reason</Label>
        <Textarea id="accept-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
      </div>
    </ActionDialog>
  );
}
