"use client";

import { CheckCheckIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { commitStatementAction } from "../../actions";

/** Commits a staged statement: every valid line goes through the same path as a callback. A batch commits once. */
export function CommitStatementDialog({ batchId, valid, errors }: { batchId: string; valid: number; errors: number }) {
  const [allowErrors, setAllowErrors] = useState(false);
  const blocked = errors > 0 && !allowErrors;
  return (
    <ActionDialog
      label="Commit statement"
      icon={<CheckCheckIcon />}
      variant="default"
      title="Commit this statement"
      description={`${valid} valid line${valid === 1 ? "" : "s"} will be recorded as payments and posted. Lines already delivered by the bank's API or an earlier file are recorded as repeats and not posted again.`}
      submitLabel="Commit"
      success="Statement committed"
      canSubmit={!blocked}
      onOpen={() => setAllowErrors(false)}
      onSubmit={() => commitStatementAction({ batchId, allowErrors })}
    >
      {errors > 0 && (
        <div className="flex items-start gap-3 rounded-lg bg-warning/10 p-3 text-sm">
          <Checkbox id="allow-errors" className="mt-0.5" checked={allowErrors} onCheckedChange={(v) => setAllowErrors(v === true)} />
          <Label htmlFor="allow-errors" className="font-normal">
            {errors} line{errors === 1 ? " has" : "s have"} errors. Commit the valid lines anyway and leave those out.
          </Label>
        </div>
      )}
    </ActionDialog>
  );
}
