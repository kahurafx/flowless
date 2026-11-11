"use client";

import { FileSearchIcon, TrashIcon, UploadIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { FieldSelect } from "@/components/field-select";
import { JobButton } from "@/components/migration/job-button";
import { Button } from "@/components/ui/button";
import { MAX_FILE_BYTES, MAX_FILES_PER_BATCH, SPLIT_TARGET_BYTES, UPLOAD_ACCEPT, entityLabel, entityOptions, guessEntity, mimeOf, partName, splitCsv } from "@/lib/migration-view";
import { announceImportFileAction, confirmImportFileAction, removeImportFileAction, stageBatchAction } from "../actions";

interface Uploaded {
  id: string;
  fileName: string;
  sizeBytes: number;
}

const fail = (message: string): false => {
  toast.error(message);
  return false;
};
const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/**
 * Q-01, Q-02: several files per batch (csv, xlsx or zip). Each goes up through the file service (announce, PUT, confirm)
 * as the subject `import_batch`. A CSV over the 50 MB limit is cut in the browser into numbered parts that each repeat
 * the header, which staging reads as one table. The entity is guessed from the name the way staging does; a different
 * choice here is sent as an override when the files are read. Spreadsheets and zips are placed by sheet and member name.
 */
export function UploadPanel({ batchId, uploaded }: { batchId: string; uploaded: Uploaded[] }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<string, string>>({});

  const put = async (file: File | Blob, fileName: string, mime: string): Promise<boolean> => {
    const fileId = crypto.randomUUID();
    const announced = await announceImportFileAction({ fileId, batchId, fileName, sizeBytes: file.size });
    if (announced.error !== null) return fail(announced.error);
    const target = announced.data.upload;
    if (!target || !/^https?:/.test(target.url)) return fail("File storage isn't set up for this environment, so files can't be uploaded.");
    const sent = await fetch(target.url, { method: "PUT", headers: { ...target.headers, "content-type": mime }, body: file }).catch(() => null);
    if (!sent?.ok) return fail(`${fileName}: the upload didn't finish. Try again.`);
    const confirmed = await confirmImportFileAction(fileId);
    if (confirmed.error !== null) return fail(confirmed.error);
    if (confirmed.data.problem) return fail(`${fileName}: ${confirmed.data.problem}`);
    return true;
  };

  const upload = async (list: FileList | null) => {
    const files = [...(list ?? [])];
    if (files.length === 0) return;
    try {
      for (const file of files) {
        const mime = mimeOf(file.name);
        if (!mime) {
          toast.error(`${file.name}: only .csv, .xlsx and .zip files can be imported`);
          continue;
        }
        setBusy(file.name);
        if (file.size > MAX_FILE_BYTES && mime === "text/csv") {
          const parts = splitCsv(await file.text(), SPLIT_TARGET_BYTES);
          if (uploaded.length + parts.length > MAX_FILES_PER_BATCH) {
            toast.error(`${file.name} would need ${parts.length} parts; a batch holds ${MAX_FILES_PER_BATCH} files`);
            continue;
          }
          for (const [i, text] of parts.entries()) {
            setBusy(`${file.name} (part ${i + 1} of ${parts.length})`);
            if (!(await put(new Blob([text], { type: "text/csv" }), partName(file.name, i + 1), mime))) break;
          }
        } else if (file.size > MAX_FILE_BYTES) {
          toast.error(`${file.name} is over ${size(MAX_FILE_BYTES)}. Split a spreadsheet or zip into smaller files.`);
        } else {
          await put(file, file.name, mime);
        }
      }
    } finally {
      setBusy(null);
      if (input.current) input.current.value = "";
      router.refresh();
    }
  };

  return (
    <section className="mb-6 rounded-xl border bg-card p-4" aria-label="Files">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Files</h2>
          <p className="text-sm text-muted-foreground">CSV, Excel (.xlsx, one table per sheet) or zip. A large table can go up as several files that each repeat the header; a CSV over {size(MAX_FILE_BYTES)} is split for you.</p>
        </div>
        <div className="flex gap-2">
          <input ref={input} type="file" multiple accept={UPLOAD_ACCEPT} hidden onChange={(e) => upload(e.target.files)} />
          <Button variant="outline" disabled={busy !== null} onClick={() => input.current?.click()}>
            <UploadIcon />
            {busy ? `Uploading ${busy}...` : "Add files"}
          </Button>
          <JobButton
            label="Read the files"
            busyLabel="Reading..."
            success="Reading the files"
            icon={<FileSearchIcon />}
            disabled={uploaded.length === 0 || busy !== null}
            run={() => stageBatchAction({ batchId, entities: overrides })}
          />
        </div>
      </div>
      {uploaded.length > 0 && (
        <ul className="mt-4 grid gap-2">
          {uploaded.map((f) => {
            const guess = guessEntity(f.fileName);
            const spreadsheet = !f.fileName.toLowerCase().endsWith(".csv");
            return (
              <li key={f.id} className="grid items-center gap-2 rounded-lg border p-2 text-sm sm:grid-cols-[1fr_16rem_auto]">
                <span className="min-w-0 break-words">
                  <span className="font-medium">{f.fileName}</span> <span className="text-muted-foreground">{size(f.sizeBytes)}</span>
                  <span className="block text-xs text-muted-foreground">{spreadsheet ? "Tables are placed by sheet or member name" : guess ? `Looks like ${entityLabel(guess)}` : "The name doesn't say which table; choose one"}</span>
                </span>
                <FieldSelect
                  value={overrides[f.id] ?? ""}
                  onChange={(v) => setOverrides((o) => ({ ...o, [f.id]: v }))}
                  options={entityOptions}
                  placeholder="Detect from the name"
                  none="Detect from the name"
                  disabled={spreadsheet}
                />
                <Button
                  variant="ghost"
                  aria-label={`Remove ${f.fileName}`}
                  onClick={async () => {
                    const result = await removeImportFileAction(f.id);
                    if (result.error !== null) toast.error(result.error);
                  }}
                >
                  <TrashIcon />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
