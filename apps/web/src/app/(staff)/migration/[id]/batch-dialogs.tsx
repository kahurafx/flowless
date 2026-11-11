"use client";

import { CheckCheckIcon, UndoIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { commitBatchAction, rollbackBatchAction } from "../actions";

/** Q-02: commit in chunks (a worker job). `resume` picks up a failed commit; failed rows are tried again. */
export function CommitDialog({ batchId, errors, wouldCreate, skipped, resume }: { batchId: string; errors: number; wouldCreate: number; skipped: number; resume: boolean }) {
  const [allowErrors, setAllowErrors] = useState(false);
  const blocked = errors > 0 && !allowErrors && !resume;
  return (
    <ActionDialog
      label={resume ? "Resume commit" : "Commit batch"}
      icon={<CheckCheckIcon />}
      variant="default"
      title={resume ? "Resume the commit" : "Commit this batch"}
      description={
        resume
          ? "The chunks already committed stay; the rest are tried again, in the same order. Running it again is safe."
          : `${wouldCreate} record${wouldCreate === 1 ? "" : "s"} will be created${skipped ? ` and ${skipped} already imported will be left alone` : ""}. It runs in the background in dependency order and can be resumed if it stops.`
      }
      submitLabel={resume ? "Resume" : "Commit"}
      success="Commit started"
      canSubmit={!blocked}
      onOpen={() => setAllowErrors(false)}
      onSubmit={() => commitBatchAction({ batchId, allowErrors })}
    >
      {errors > 0 && !resume && (
        <div className="flex items-start gap-3 rounded-lg bg-warning/10 p-3 text-sm">
          <Checkbox id="allow-errors" className="mt-0.5" checked={allowErrors} onCheckedChange={(v) => setAllowErrors(v === true)} />
          <Label htmlFor="allow-errors" className="font-normal">
            {errors} row{errors === 1 ? " has" : "s have"} errors. Commit the valid rows anyway and leave those out. Rows that depend on a left-out row will fail and be listed.
          </Label>
        </div>
      )}
    </ActionDialog>
  );
}

/** Q-02: removes only what the batch created. The API refuses, with the reasons, when something depends on it; they show here. */
export function RollbackDialog({ batchId }: { batchId: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Roll back"
      icon={<UndoIcon />}
      variant="destructive"
      title="Roll back this batch"
      description="Everything this batch created is removed together, or nothing is. It is refused, with the reasons, when later records depend on it (for example later batches, payments or credit notes)."
      submitLabel="Roll back"
      success="Batch rolled back"
      canSubmit={reason.trim() !== ""}
      onOpen={() => setReason("")}
      onSubmit={() => rollbackBatchAction({ batchId, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor="rollback-reason">Reason</Label>
        <Textarea id="rollback-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
      </div>
    </ActionDialog>
  );
}
