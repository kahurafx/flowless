"use client";

import { PlayIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { runReconciliationAction } from "../actions";

/** P-08: run a day now. Safe to repeat: it adds a run, and the newest run is the current one. */
export function RunNowDialog() {
  const [day, setDay] = useState("");
  return (
    <ActionDialog
      label="Run now"
      icon={<PlayIcon />}
      variant="default"
      title="Run the reconciliation"
      description="Compares the provider's report, Flowless and the ledger for one day. Leave the day empty for yesterday. Running a day again adds a run and clears what is no longer wrong."
      submitLabel="Run reconciliation"
      success="Reconciliation run"
      onOpen={() => setDay("")}
      onSubmit={() => runReconciliationAction(day)}
    >
      <div className="grid gap-2">
        <Label htmlFor="recon-day">Day (optional)</Label>
        <Input id="recon-day" type="date" value={day} onChange={(e) => setDay(e.target.value)} className="w-48" />
      </div>
    </ActionDialog>
  );
}
