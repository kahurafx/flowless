"use client";

import { PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  bucketNames,
  disputesFromForm,
  disputesToForm,
  reasonsFromForm,
  reasonsToForm,
  upperDaysFromForm,
  upperDaysToForm,
  type DisputesForm,
  type ReasonRow,
} from "@/lib/collections-money-view";
import { SettingShell, type SettingMeta } from "../../accounts/setting-shell";
import { useDraft, type FormFrame } from "../../accounts/use-draft";

/** `collections.disputes` (D-04): the caps a rebate may not pass, and the invoice type its credit note is numbered under. */
export function DisputesSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const draft = useDraft<DisputesForm>(disputesToForm(value, frame.currency));
  const f = draft.value;
  return (
    <SettingShell
      title="Disputes and rebates"
      description="The most one rebate may be, and the invoice type its credit note is numbered under. A rebate over a limit is refused when it is decided, never reduced. Who approves is set in the approval policy below."
      meta={meta}
      dirty={draft.dirty}
      build={() => disputesFromForm(f, frame.currency)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="rebate-percent">Most a rebate may be, percent of the bill or line</Label>
          <Input id="rebate-percent" value={f.maxPercent} onChange={(e) => draft.set({ ...f, maxPercent: e.target.value })} inputMode="decimal" className="w-32" />
          <span className="text-xs text-muted-foreground">100 allows crediting the whole bill.</span>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="rebate-amount">Most a rebate may be, in {frame.currency}</Label>
          <Input id="rebate-amount" value={f.maxAmount} onChange={(e) => draft.set({ ...f, maxAmount: e.target.value })} inputMode="decimal" placeholder="No limit" className="w-40" />
        </div>
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor="rebate-type">Invoice type for the credit note</Label>
          <Input id="rebate-type" value={f.invoiceTypeCode} onChange={(e) => draft.set({ ...f, invoiceTypeCode: e.target.value })} maxLength={60} placeholder="Follow the bill's own type" className="max-w-sm" />
          <span className="text-xs text-muted-foreground">A Tariffs invoice type code. Empty numbers the credit note like the bill it corrects.</span>
        </div>
      </div>
    </SettingShell>
  );
}

/** `collections.writeOff` (D-05): the reason codes, which kind of request each serves and its own hard limit. */
export function WriteOffSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const draft = useDraft<{ reasons: ReasonRow[]; invoiceTypeCode: string }>(reasonsToForm(value, frame.currency));
  const { reasons, invoiceTypeCode } = draft.value;
  const set = (i: number, patch: Partial<ReasonRow>) => draft.set({ invoiceTypeCode, reasons: reasons.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <SettingShell
      title="Write-off and waiver reasons"
      description="The reason codes a request can carry. A request above a reason's limit is refused outright, whatever the approvers would say. A code already used by a request should be switched off, not removed."
      meta={meta}
      dirty={draft.dirty}
      build={() => reasonsFromForm(draft.value, frame.currency)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-3">
        {reasons.length === 0 && <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">No reasons: nobody can ask for a write-off or a waiver until one is added.</p>}
        {reasons.map((r, i) => (
          <fieldset key={i} className="grid gap-3 rounded-lg border p-3">
            <legend className="px-1 text-sm text-muted-foreground">Reason {i + 1}</legend>
            <div className="flex flex-wrap items-end gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor={`reason-code-${i}`} className="text-xs text-muted-foreground">
                  Code
                </Label>
                <Input id={`reason-code-${i}`} value={r.code} onChange={(e) => set(i, { code: e.target.value })} maxLength={32} className="w-44 font-mono text-xs uppercase" />
              </div>
              <div className="grid min-w-48 flex-1 gap-1.5">
                <Label htmlFor={`reason-label-${i}`} className="text-xs text-muted-foreground">
                  Name
                </Label>
                <Input id={`reason-label-${i}`} value={r.label} onChange={(e) => set(i, { label: e.target.value })} maxLength={80} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`reason-max-${i}`} className="text-xs text-muted-foreground">
                  Limit ({frame.currency})
                </Label>
                <Input id={`reason-max-${i}`} value={r.maxAmount} onChange={(e) => set(i, { maxAmount: e.target.value })} inputMode="decimal" placeholder="None" className="w-36" />
              </div>
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove reason ${i + 1}`} onClick={() => draft.set({ invoiceTypeCode, reasons: reasons.filter((_, j) => j !== i) })}>
                <Trash2Icon />
              </Button>
            </div>
            <div className="flex flex-wrap gap-5">
              <div className="flex items-center gap-2">
                <Checkbox id={`reason-wo-${i}`} checked={r.writeOff} onCheckedChange={(v) => set(i, { writeOff: v === true })} />
                <Label htmlFor={`reason-wo-${i}`}>For write-offs</Label>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id={`reason-pw-${i}`} checked={r.waiver} onCheckedChange={(v) => set(i, { waiver: v === true })} />
                <Label htmlFor={`reason-pw-${i}`}>For penalty waivers</Label>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id={`reason-on-${i}`} checked={r.active} onCheckedChange={(v) => set(i, { active: v === true })} />
                <Label htmlFor={`reason-on-${i}`}>In use</Label>
              </div>
            </div>
          </fieldset>
        ))}
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => draft.set({ invoiceTypeCode, reasons: [...reasons, { code: "", label: "", writeOff: true, waiver: false, maxAmount: "", active: true }] })}>
            <PlusIcon />
            Add a reason
          </Button>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="writeoff-type">Invoice type for a credit note that cites no bill</Label>
          <Input id="writeoff-type" value={invoiceTypeCode} onChange={(e) => draft.set({ reasons, invoiceTypeCode: e.target.value })} maxLength={40} placeholder="The account's newest bill's type" className="max-w-sm" />
          <span className="text-xs text-muted-foreground">Used when an imported balance is written off and no bill of ours is behind it.</span>
        </div>
      </div>
    </SettingShell>
  );
}

/** `collections.ageing` (D-06): the upper limit, in days past due, of every bucket but the last. */
export function AgeingSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const draft = useDraft<string>(upperDaysToForm(value));
  const built = upperDaysFromForm(draft.value);
  return (
    <SettingShell
      title="Debtor ageing buckets"
      description="Where the buckets end, in days past the due date. The last bucket has no end."
      meta={meta}
      dirty={draft.dirty}
      build={() => upperDaysFromForm(draft.value)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="ageing-days">Limits in days, separated by commas</Label>
        <Input id="ageing-days" value={draft.value} onChange={(e) => draft.set(e.target.value)} className="max-w-sm" aria-describedby="ageing-preview" />
        <span id="ageing-preview" className="text-xs text-muted-foreground" aria-live="polite">
          {built.ok ? `Buckets: ${bucketNames(built.value.upperDays).join(", ")}` : built.problems.join(". ")}
        </span>
      </div>
    </SettingShell>
  );
}
