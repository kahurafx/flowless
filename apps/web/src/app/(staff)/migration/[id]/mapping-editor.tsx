"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { setMappingAction } from "../actions";

interface Column {
  key: string;
  label: string;
  required: boolean;
  description: string | null;
}

/**
 * Q-01: which header of the files feeds each template column. Auto-mapping matched what it could by key or label;
 * a change sends the batch back to "files read" so every row is validated again under the new mapping.
 */
export function MappingEditor({ batchId, entity, label, columns, headers, initial, readOnly }: { batchId: string; entity: string; label: string; columns: Column[]; headers: string[]; initial: Record<string, string>; readOnly: boolean }) {
  const [mapping, setMapping] = useState<Record<string, string>>(initial);
  const [pending, start] = useTransition();
  const options = headers.map((h) => ({ value: h, label: h }));
  const dirty = JSON.stringify(Object.entries(mapping).filter(([, v]) => v).sort()) !== JSON.stringify(Object.entries(initial).filter(([, v]) => v).sort());
  const missing = columns.filter((c) => c.required && !mapping[c.key]);
  return (
    <details className="rounded-xl border bg-card" open={missing.length > 0}>
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
        {label}
        {missing.length > 0 && <span className="ml-2 text-destructive">{missing.length} required column{missing.length === 1 ? "" : "s"} not mapped</span>}
      </summary>
      <div className="grid gap-2 border-t p-4">
        {columns.map((c) => (
          <div key={c.key} className="grid items-center gap-2 sm:grid-cols-[16rem_1fr]">
            <div className="text-sm">
              <span className="font-medium">{c.label}</span>
              {c.required && <span className="text-destructive"> *</span>}
              <span className="block font-mono text-xs text-muted-foreground">{c.key}</span>
            </div>
            <FieldSelect value={mapping[c.key] ?? ""} onChange={(v) => setMapping((m) => ({ ...m, [c.key]: v }))} options={options} placeholder="Not mapped" none="Not mapped" disabled={readOnly} />
          </div>
        ))}
        {!readOnly && (
          <div className="flex justify-end">
            <Button
              disabled={!dirty || pending}
              onClick={() =>
                start(async () => {
                  const result = await setMappingAction({ batchId, entity, mapping });
                  if (result.error !== null) return void toast.error(result.error);
                  toast.success(result.data.changed ? "Mapping saved. Validate the batch again." : "Nothing changed");
                })
              }
            >
              {pending ? "Saving..." : "Save mapping"}
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}
