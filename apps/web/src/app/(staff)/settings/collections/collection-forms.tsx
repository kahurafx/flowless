"use client";

import { STAGE_ACTIONS } from "@flowless/shared-types";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { STAGE_ACTION_LABELS } from "@/lib/collection-tasks-view";
import {
  commitmentsFromForm,
  commitmentsToForm,
  emptyKind,
  emptyStage,
  rulesFromForm,
  rulesToForm,
  stageOrderWarnings,
  type CommitmentsForm,
  type KindRow,
  type RulesForm,
  type StageRow,
} from "@/lib/collections-settings";
import { SettingShell, type SettingMeta } from "../accounts/setting-shell";
import { useDraft, type FormFrame } from "../accounts/use-draft";

const actionOptions = STAGE_ACTIONS.map((value) => ({ value, label: STAGE_ACTION_LABELS[value] }));

const ACTION_HINTS: Record<(typeof STAGE_ACTIONS)[number], string> = {
  reminder: "Sends the reminder text by SMS and closes the task. Needs Communications; without it the task stays open for the office.",
  final_notice: "Sends the final notice by SMS and closes the task.",
  disconnection_list: "Puts the account on the disconnection list, unless a commitment, dispute, reading disagreement or payment claim keeps it off.",
  collector_task: "Raises a task for a collector to call or visit.",
};

/** D-01: the staged collection rules. The daily run stays off until switched on here; "Run now" on the Runs page always works. */
export function CollectionRulesForm({ meta, value, frame, categories }: { meta: SettingMeta; value: unknown; frame: FormFrame; categories: { value: string; label: string }[] | null }) {
  const draft = useDraft<RulesForm>(rulesToForm(value, frame.currency));
  const form = draft.value;
  const setStage = (i: number, patch: Partial<StageRow>) => draft.set({ ...form, stages: form.stages.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const warnings = stageOrderWarnings(form.stages);
  return (
    <SettingShell
      title="Collection stages"
      description="Stages by days overdue and overdue balance, each with an action. An account is at the highest stage whose days and balance it meets. Days count from the oldest overdue due date; the balance is what is overdue, never more than the account owes."
      meta={meta}
      dirty={draft.dirty}
      build={() => rulesFromForm(form, frame.currency)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="flex items-start gap-3">
        <Checkbox id="rules-enabled" className="mt-0.5" checked={form.enabled} onCheckedChange={(v) => draft.set({ ...form, enabled: v === true })} />
        <div className="grid gap-0.5">
          <Label htmlFor="rules-enabled">Run the stages every day</Label>
          <span className="text-xs text-muted-foreground">Off by default. While it is off nothing is raised or sent on its own; commitments are still checked daily. A manual run from the Runs page always works.</span>
        </div>
      </div>

      <div className="grid gap-4">
        {form.stages.length === 0 && <p className="text-sm text-muted-foreground">No stages yet. Add one to start.</p>}
        {form.stages.map((s, i) => {
          const id = `stage-${i}`;
          return (
            <fieldset key={i} className="grid gap-3 rounded-lg border p-3">
              <legend className="px-1 text-sm font-medium">Stage {i + 1}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-name`}>Name</Label>
                  <Input id={`${id}-name`} value={s.name} onChange={(e) => setStage(i, { name: e.target.value })} maxLength={80} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-key`}>Key</Label>
                  <Input id={`${id}-key`} value={s.key} onChange={(e) => setStage(i, { key: e.target.value })} maxLength={40} className="font-mono text-xs" aria-describedby={`${id}-key-hint`} />
                  <span id={`${id}-key-hint`} className="text-xs text-muted-foreground">Tasks are one per account and key. Leave it alone once tasks use it.</span>
                </div>
                <div className="grid gap-1.5 sm:col-span-2">
                  <Label htmlFor={`${id}-action`}>Action</Label>
                  <FieldSelect id={`${id}-action`} value={s.action} onChange={(v) => setStage(i, { action: STAGE_ACTIONS.find((a) => a === v) ?? "reminder" })} options={actionOptions} placeholder="Choose" />
                  <span className="text-xs text-muted-foreground">{ACTION_HINTS[s.action]}</span>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-days`}>Days overdue (at least)</Label>
                  <Input id={`${id}-days`} value={s.minDaysOverdue} onChange={(e) => setStage(i, { minDaysOverdue: e.target.value })} inputMode="numeric" className="w-28" />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-balance`}>Overdue balance (at least)</Label>
                  <div className="flex items-center gap-2">
                    <Input id={`${id}-balance`} value={s.minBalance} onChange={(e) => setStage(i, { minBalance: e.target.value })} inputMode="decimal" className="w-36" />
                    <span className="text-sm text-muted-foreground">{frame.currency}</span>
                  </div>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-repeat`}>Wait before raising it again (days)</Label>
                  <Input id={`${id}-repeat`} value={s.repeatAfterDays} onChange={(e) => setStage(i, { repeatAfterDays: e.target.value })} inputMode="numeric" className="w-28" aria-describedby={`${id}-repeat-hint`} />
                  <span id={`${id}-repeat-hint`} className="text-xs text-muted-foreground">After a person closes the task while the arrears last.</span>
                </div>
                {(s.action === "reminder" || s.action === "final_notice") && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-template`}>Message template key (optional)</Label>
                    <Input id={`${id}-template`} value={s.template} onChange={(e) => setStage(i, { template: e.target.value })} maxLength={100} className="font-mono text-xs" placeholder={s.action === "reminder" ? "collections.reminder" : "collections.final_notice"} />
                  </div>
                )}
              </div>
              {categories ? (
                <fieldset className="grid gap-2">
                  <legend className="text-sm">Only for these categories (none ticked: every category)</legend>
                  <ul className="flex flex-wrap gap-x-5 gap-y-2">
                    {categories.map((c) => (
                      <li key={c.value} className="flex items-center gap-2">
                        <Checkbox
                          id={`${id}-cat-${c.value}`}
                          checked={s.categoryIds.includes(c.value)}
                          onCheckedChange={(v) => setStage(i, { categoryIds: v === true ? [...s.categoryIds, c.value] : s.categoryIds.filter((x) => x !== c.value) })}
                        />
                        <Label htmlFor={`${id}-cat-${c.value}`}>{c.label}</Label>
                      </li>
                    ))}
                  </ul>
                  <span className="text-xs text-muted-foreground">A category-specific stage replaces the general stage with the same key for that category.</span>
                </fieldset>
              ) : (
                s.categoryIds.length > 0 && <p className="text-xs text-muted-foreground">Limited to {s.categoryIds.length} categor{s.categoryIds.length === 1 ? "y" : "ies"} (they can be changed when Tariffs is available).</p>
              )}
              <div>
                <Button type="button" variant="ghost" size="sm" onClick={() => draft.set({ ...form, stages: form.stages.filter((_, j) => j !== i) })}>
                  <Trash2Icon />
                  Remove stage {i + 1}
                </Button>
              </div>
            </fieldset>
          );
        })}
        {warnings.length > 0 && (
          <ul role="status" className="grid gap-1 text-xs text-warning">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        <div>
          <Button type="button" variant="outline" onClick={() => draft.set({ ...form, stages: [...form.stages, emptyStage()] })}>
            <PlusIcon />
            Add a stage
          </Button>
        </div>
      </div>
    </SettingShell>
  );
}

/** D-02: the kinds of promise offered and the grace days before an unpaid installment defaults it. */
export function CommitmentsSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const draft = useDraft<CommitmentsForm>(commitmentsToForm(value));
  const form = draft.value;
  const setKind = (i: number, patch: Partial<KindRow>) => draft.set({ ...form, kinds: form.kinds.map((k, j) => (j === i ? { ...k, ...patch } : k)) });
  return (
    <SettingShell
      title="Customer commitments"
      description="The kinds of payment promise offered, each with the most installments it allows and the days it must be finished within. A commitment in good standing keeps the account off the disconnection list; it does not pause reminders."
      meta={meta}
      dirty={draft.dirty}
      build={() => commitmentsFromForm(form)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="commit-grace">Grace days</Label>
        <Input id="commit-grace" value={form.graceDays} onChange={(e) => draft.set({ ...form, graceDays: e.target.value })} inputMode="numeric" className="w-28" aria-describedby="commit-grace-hint" />
        <span id="commit-grace-hint" className="text-xs text-muted-foreground">Days after an installment is due before an unpaid one defaults the commitment (0 to 30).</span>
      </div>
      <div className="grid gap-4">
        {form.kinds.map((k, i) => {
          const id = `kind-${i}`;
          return (
            <fieldset key={i} className="grid gap-3 rounded-lg border p-3">
              <legend className="px-1 text-sm font-medium">Kind {i + 1}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-label`}>Name</Label>
                  <Input id={`${id}-label`} value={k.label} onChange={(e) => setKind(i, { label: e.target.value })} maxLength={80} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-key`}>Key</Label>
                  <Input id={`${id}-key`} value={k.key} onChange={(e) => setKind(i, { key: e.target.value })} maxLength={40} className="font-mono text-xs" />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-max`}>Most installments</Label>
                  <Input id={`${id}-max`} value={k.maxInstallments} onChange={(e) => setKind(i, { maxInstallments: e.target.value })} inputMode="numeric" className="w-28" aria-describedby={`${id}-max-hint`} />
                  <span id={`${id}-max-hint`} className="text-xs text-muted-foreground">1 is a single promise.</span>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-span`}>Finished within (days)</Label>
                  <Input id={`${id}-span`} value={k.maxSpanDays} onChange={(e) => setKind(i, { maxSpanDays: e.target.value })} inputMode="numeric" className="w-28" />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id={`${id}-active`} checked={k.active} onCheckedChange={(v) => setKind(i, { active: v === true })} />
                <Label htmlFor={`${id}-active`}>Offered (an unticked kind cannot be chosen for a new commitment; existing ones are unaffected)</Label>
              </div>
              <div>
                <Button type="button" variant="ghost" size="sm" onClick={() => draft.set({ ...form, kinds: form.kinds.filter((_, j) => j !== i) })} disabled={form.kinds.length === 1}>
                  <Trash2Icon />
                  Remove kind {i + 1}
                </Button>
              </div>
            </fieldset>
          );
        })}
        <div>
          <Button type="button" variant="outline" onClick={() => draft.set({ ...form, kinds: [...form.kinds, emptyKind()] })}>
            <PlusIcon />
            Add a kind
          </Button>
        </div>
      </div>
    </SettingShell>
  );
}
