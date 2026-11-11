"use client";

import { UploadIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { announceStatementAction, confirmStatementFileAction, stageStatementAction } from "../actions";

/**
 * P-01: pick the bank's CSV. It is announced to the file service as the subject `payment_statement`
 * (the batch id is minted here), PUT straight to storage, confirmed, then staged: the server reads it
 * under the configured column mapping and shows every line's errors before anything is posted.
 */
export function StatementUpload() {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (list: FileList | null) => {
    const file = list?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const batchId = crypto.randomUUID();
      const fileId = crypto.randomUUID();
      const announced = await announceStatementAction({ fileId, batchId, fileName: file.name, sizeBytes: file.size });
      if (announced.error !== null) return void toast.error(announced.error);
      const target = announced.data.upload;
      if (!target || !/^https?:/.test(target.url)) return void toast.error("File storage isn't set up for this environment, so a statement can't be uploaded.");
      const put = await fetch(target.url, { method: "PUT", headers: { ...target.headers, "content-type": "text/csv" }, body: file }).catch(() => null);
      if (!put?.ok) return void toast.error("The upload didn't finish. Try again.");
      const confirmed = await confirmStatementFileAction(fileId);
      if (confirmed.error !== null) return void toast.error(confirmed.error);
      if (confirmed.data.problem) return void toast.error(confirmed.data.problem);
      const staged = await stageStatementAction({ batchId, fileId });
      if (staged.error !== null) return void toast.error(staged.error);
      router.push(`/payments/statements/${staged.data.batchId}`);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <>
      <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => upload(e.target.files)} />
      <Button disabled={busy} onClick={() => input.current?.click()}>
        <UploadIcon />
        {busy ? "Uploading..." : "Upload a statement"}
      </Button>
    </>
  );
}
