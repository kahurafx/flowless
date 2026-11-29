"use client";

import { DISPOSITIONS, READING_OUTCOMES } from "@flowless/shared-types";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  BULK_MODE_LABELS,
  BULK_TASK_MODES,
  DISPOSITION_LABELS,
  OUTCOME_FIELD_LABELS,
  POLICY_KEYS,
  POLICY_SPECS,
  assigneeChoice,
  assumedFromForm,
  assumedToForm,
  emptyAssumed,
  emptySchedule,
  outcomesFromForm,
  outcomesToForm,
  schedulesFromForm,
  schedulesToForm,
  triggersSpecFor,
  triggersValueFor,
  valueFromForm,
  valueToForm,
  type FieldSpec,
  type InvoiceTypeChoice,
  type OutcomeForm,
  type AssumedRow,
  type ScheduleRow,
} from "@/lib/policy-settings";
import { categoriesFromForm, categoriesToForm, type CategoryRow } from "@/lib/portal-view";
import { SettingShell, type SettingMeta } from "./accounts/setting-shell";
import { useDraft, type FormFrame } from "./accounts/use-draft";

function Field({ spec, value, onChange, currency, choices }: { spec: FieldSpec; value: string; onChange: (v: string) => void; currency: string; choices?: PolicyChoices | undefined }) {
  const id = `f-${spec.path.replace(/\./g, "-")}`;
  if (spec.kind === "bool") {
    return (
      <div className="flex items-start gap-3">
        <Checkbox id={id} className="mt-0.5" checked={value === "true"} onCheckedChange={(v) => onChange(v === true ? "true" : "false")} />
        <div className="grid gap-0.5">
          <Label htmlFor={id}>{spec.label}</Label>
          {spec.hint && <span className="text-xs text-muted-foreground">{spec.hint}</span>}
        </div>
      </div>
    );
  }
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{spec.label}</Label>
      {spec.kind === "uuid" ? (
        <FieldSelect id={id} value={value} onChange={onChange} options={(spec.choices === "stores" ? choices?.stores : choices?.people) ?? []} placeholder="None" none="None" />
      ) : spec.kind === "select" ? (
        <FieldSelect id={id} value={value} onChange={onChange} options={spec.options ?? []} placeholder="Choose" />
      ) : spec.kind === "textarea" ? (
        <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={3} maxLength={500} />
      ) : (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            inputMode={spec.kind === "text" || spec.kind === "list" ? "text" : "decimal"}
            className={spec.kind === "text" ? "max-w-sm" : spec.kind === "list" ? "max-w-lg" : "w-40"}
            placeholder={spec.nullable ? "None" : undefined}
          />
          {spec.kind === "money" && <span className="text-sm text-muted-foreground">{currency}</span>}
        </div>
      )}
      {spec.hint && <span className="text-xs text-muted-foreground">{spec.hint}</span>}
    </div>
  );
}

/** The lists a `uuid` field offers: members and active stores. */
export interface PolicyChoices {
  people: { value: string; label: string }[];
  stores: { value: string; label: string }[];
}

/** A setting described by `POLICY_SPECS`: its fields, saved as a new version (K-10). */
export function PolicySettingForm({ settingKey, meta, value: stored, frame, choices, invoiceTypes = [] }: { settingKey: string; meta: SettingMeta; value: unknown; frame: FormFrame; choices?: PolicyChoices; invoiceTypes?: readonly InvoiceTypeChoice[] }) {
  // The triggers setting lists the organization's invoice types (N-01); every other setting is as its spec says.
  const spec = triggersSpecFor(POLICY_SPECS[settingKey]!, invoiceTypes);
  const value = settingKey === POLICY_KEYS.communicationsTriggers ? triggersValueFor(stored, invoiceTypes) : stored;
  const draft = useDraft(valueToForm(spec, value, frame.currency));
  return (
    <SettingShell
      title={spec.title}
      description={spec.description}
      meta={meta}
      dirty={draft.dirty}
      build={() => valueFromForm(spec, draft.value, frame.currency, value)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {spec.fields.map((f) => (
          <div key={f.path} className={f.kind === "textarea" ? "sm:col-span-2" : undefined}>
            <Field spec={f} value={draft.value[f.path] ?? ""} onChange={(v) => draft.set({ ...draft.value, [f.path]: v })} currency={frame.currency} choices={choices} />
          </div>
        ))}
      </div>
    </SettingShell>
  );
}

/** M-06: what billing does for each thing a reader can find. Left on "engine default" it is not stored. */
export function OutcomesSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const draft = useDraft<OutcomeForm>(outcomesToForm(value));
  return (
    <SettingShell
      title="Reading outcomes"
      description="What billing does for each thing a reader can find at the meter. Only the outcomes you change are stored; the rest follow the billing engine's defaults."
      meta={meta}
      dirty={draft.dirty}
      build={() => outcomesFromForm(draft.value)}
      onDiscard={draft.reset}
      {...frame}
    >
      <ul className="grid gap-3 sm:grid-cols-2">
        {READING_OUTCOMES.map((o) => (
          <li key={o} className="grid gap-1.5">
            <Label htmlFor={`outcome-${o}`}>{OUTCOME_FIELD_LABELS[o]}</Label>
            <FieldSelect
              id={`outcome-${o}`}
              value={draft.value[o]}
              onChange={(v) => draft.set({ ...draft.value, [o]: DISPOSITIONS.find((d) => d === v) ?? "" })}
              options={DISPOSITIONS.map((d) => ({ value: d, label: DISPOSITION_LABELS[d] }))}
              placeholder="Engine default"
              none="Engine default"
            />
          </li>
        ))}
      </ul>
    </SettingShell>
  );
}

/** M-12: when each DMA's bulk meters are due, and the reading jobs raised for them (W-01, W-02). */
export function BulkSchedulesForm({
  meta,
  value,
  frame,
  dmas,
  archivedDmas,
  people,
  assignees,
  jobsAvailable,
}: {
  meta: SettingMeta;
  value: unknown;
  frame: FormFrame;
  dmas: { value: string; label: string }[];
  archivedDmas: { value: string; label: string }[];
  people: { value: string; label: string }[];
  /** Per DMA id, who can be given its jobs; null or missing when not known. */
  assignees: Record<string, string[] | null>;
  /** Work Orders is licensed in full. */
  jobsAvailable: boolean;
}) {
  const draft = useDraft<ScheduleRow[]>(schedulesToForm(value));
  const rows = draft.value;
  const stored = schedulesToForm(value);
  const set = (i: number, patch: Partial<ScheduleRow>) => draft.set(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <SettingShell
      title="Bulk meter schedules"
      description="When the bulk meters of each DMA are due for reading, and whether a reading job is raised for them. A DMA with no schedule has none."
      meta={meta}
      dirty={draft.dirty}
      build={() => schedulesFromForm(rows)}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-1 rounded-lg bg-muted p-3 text-sm text-muted-foreground">
        <p>With reading jobs on, each due meter gets its own job, assigned to the person you choose and due the same day. No new job is raised for a meter while one is open.</p>
        <p>Jobs are raised in the name of whoever last saved these schedules. Saving without a change makes no new version, so it does not change that name. A change does not reassign or cancel open jobs.</p>
        {!jobsAvailable && (
          <p className="text-warning">Reading jobs need the Work Orders module, which this organization does not license, so none are raised. Stored choices are kept, and a schedule&apos;s jobs can be switched off here.</p>
        )}
      </div>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">No schedules yet.</p>}
      <div className="grid gap-3">
        {rows.map((r, i) => {
          const choice = assigneeChoice(r, { jobsAvailable, eligible: assignees[r.dmaId] ?? null, people });
          // Without Work Orders jobs can only be switched off, or back to what is stored.
          const storedMode = stored.find((s) => s.dmaId === r.dmaId)?.mode;
          const modes = BULK_TASK_MODES.filter((m) => jobsAvailable || m === "off" || m === r.mode || m === storedMode);
          return (
            <fieldset key={i} className="grid gap-3 rounded-lg border p-3">
              <legend className="sr-only">Schedule {i + 1}</legend>
              <div className="flex flex-wrap items-end gap-3">
                <div className="grid min-w-48 flex-1 gap-1.5">
                  <Label htmlFor={`sched-dma-${i}`}>DMA</Label>
                  <FieldSelect id={`sched-dma-${i}`} value={r.dmaId} onChange={(v) => set(i, { dmaId: v })} options={[...dmas, ...archivedDmas.filter((d) => d.value === r.dmaId)]} placeholder="Choose a DMA" />
                </div>
                <div className="grid min-w-56 flex-1 gap-1.5">
                  <Label htmlFor={`sched-mode-${i}`}>Reading jobs</Label>
                  <FieldSelect
                    id={`sched-mode-${i}`}
                    value={r.mode}
                    onChange={(v) => set(i, { mode: BULK_TASK_MODES.find((m) => m === v) ?? "off" })}
                    options={modes.map((m) => ({ value: m, label: BULK_MODE_LABELS[m] }))}
                    placeholder="Choose"
                  />
                </div>
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove schedule ${i + 1}`} onClick={() => draft.set(rows.filter((_, j) => j !== i))}>
                  <Trash2Icon />
                </Button>
              </div>
              <div className="flex flex-wrap items-start gap-3">
                {r.mode !== "one_off" && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={`sched-days-${i}`}>Every (days)</Label>
                    <Input id={`sched-days-${i}`} value={r.everyDays} onChange={(e) => set(i, { everyDays: e.target.value })} inputMode="numeric" className="w-24" aria-describedby={`sched-days-hint-${i}`} />
                    <span id={`sched-days-hint-${i}`} className="text-xs text-muted-foreground">
                      1 = daily
                    </span>
                  </div>
                )}
                <div className="grid gap-1.5">
                  <Label htmlFor={`sched-start-${i}`}>{r.mode === "one_off" ? "On" : "From"}</Label>
                  <Input id={`sched-start-${i}`} type="date" value={r.startDate} onChange={(e) => set(i, { startDate: e.target.value })} className="w-auto" />
                </div>
                {r.mode === "repeating" && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={`sched-end-${i}`}>Until (optional)</Label>
                    <Input id={`sched-end-${i}`} type="date" min={r.startDate || undefined} value={r.endDate} onChange={(e) => set(i, { endDate: e.target.value })} className="w-auto" />
                  </div>
                )}
                {r.mode !== "off" && (
                  <div className="grid min-w-48 flex-1 gap-1.5">
                    <Label htmlFor={`sched-who-${i}`}>Assign jobs to</Label>
                    <FieldSelect
                      id={`sched-who-${i}`}
                      value={r.assigneeUserId}
                      onChange={(v) => set(i, { assigneeUserId: v })}
                      options={choice.options}
                      placeholder="Nobody"
                      none="Nobody"
                      disabled={!jobsAvailable}
                    />
                  </div>
                )}
              </div>
              {choice.warning && (
                <p role="status" className="text-xs text-warning">
                  {choice.warning}
                </p>
              )}
            </fieldset>
          );
        })}
      </div>
      <div>
        <Button type="button" variant="outline" onClick={() => draft.set([...rows, emptySchedule])}>
          <PlusIcon />
          Add a schedule
        </Button>
      </div>
    </SettingShell>
  );
}

/** U-01: the complaint deadlines (ordinary fields) and the categories customers pick from (a list of key and name). */
export function ComplaintsSettingForm({ meta, value, frame }: { meta: SettingMeta; value: unknown; frame: FormFrame }) {
  const spec = POLICY_SPECS["portal.complaints"]!;
  const draft = useDraft<{ fields: Record<string, string>; categories: CategoryRow[] }>({ fields: valueToForm(spec, value, frame.currency), categories: categoriesToForm(value) });
  const { fields, categories } = draft.value;
  const setCategory = (i: number, patch: Partial<CategoryRow>) => draft.set({ fields, categories: categories.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  return (
    <SettingShell
      title={spec.title}
      description={spec.description}
      meta={meta}
      dirty={draft.dirty}
      build={() => {
        const numbers = valueFromForm(spec, fields, frame.currency, value);
        const cats = categoriesFromForm(categories);
        if (!numbers.ok || !cats.ok) return { ok: false, problems: [...(numbers.ok ? [] : numbers.problems), ...(cats.ok ? [] : cats.problems)] };
        return { ok: true, value: { ...(numbers.value as Record<string, unknown>), categories: cats.value } };
      }}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {spec.fields.map((f) => (
          <Field key={f.path} spec={f} value={fields[f.path] ?? ""} onChange={(v) => draft.set({ fields: { ...fields, [f.path]: v }, categories })} currency={frame.currency} />
        ))}
      </div>
      <fieldset className="mt-6 grid gap-3">
        <legend className="text-sm font-medium">Categories customers choose from</legend>
        <p className="text-xs text-muted-foreground">The key is kept on each complaint; change a name freely, but leave a key alone once complaints use it. A new row may leave the key empty.</p>
        {categories.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <Input aria-label={`Category ${i + 1} name`} value={c.label} onChange={(e) => setCategory(i, { label: e.target.value })} maxLength={80} className="w-56" />
            <Input aria-label={`Category ${i + 1} key`} value={c.key} onChange={(e) => setCategory(i, { key: e.target.value })} maxLength={40} className="w-44 font-mono text-xs" placeholder="key" />
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove category ${i + 1}`} onClick={() => draft.set({ fields, categories: categories.filter((_, j) => j !== i) })}>
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => draft.set({ fields, categories: [...categories, { key: "", label: "" }] })}>
            <PlusIcon />
            Add a category
          </Button>
        </div>
      </fieldset>
    </SettingShell>
  );
}

/** R-02: units a month assumed for flat-rate and unmetered accounts, one row per tariff category code. */
export function AssumedConsumptionForm({ meta, value, frame, categories = [] }: { meta: SettingMeta; value: unknown; frame: FormFrame; categories?: readonly { code: string; name: string }[] }) {
  const draft = useDraft<AssumedRow[]>(assumedToForm(value));
  const rows = draft.value;
  const set = (i: number, patch: Partial<AssumedRow>) => draft.set(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <SettingShell
      title="Assumed consumption"
      description="Units a month assumed for flat-rate and unmetered accounts, by tariff category code. A category left out is not assumed: its accounts count as unmeasured, never as a guess."
      meta={meta}
      dirty={draft.dirty}
      build={() => assumedFromForm(rows)}
      onDiscard={draft.reset}
      {...frame}
    >
      {rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing is assumed yet.</p>}
      <div className="grid gap-3">
        {rows.map((r, i) => (
          <div key={i} className="flex flex-wrap items-end gap-3 rounded-lg border p-3">
            <div className="grid gap-1.5">
              <Label htmlFor={`assumed-code-${i}`}>Tariff category code</Label>
              {categories.length > 0 ? (
                <FieldSelect
                  id={`assumed-code-${i}`}
                  value={r.code}
                  onChange={(v) => set(i, { code: v })}
                  options={[...categories.map((c) => ({ value: c.code, label: `${c.name} (${c.code})` })), ...(r.code && !categories.some((c) => c.code === r.code) ? [{ value: r.code, label: `${r.code} (not a tariff category)` }] : [])]}
                  placeholder="Choose a category"
                  className="w-64"
                />
              ) : (
                <Input id={`assumed-code-${i}`} value={r.code} onChange={(e) => set(i, { code: e.target.value })} className="w-48" />
              )}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`assumed-units-${i}`}>Units a month</Label>
              <Input id={`assumed-units-${i}`} value={r.units} onChange={(e) => set(i, { units: e.target.value })} inputMode="decimal" className="w-32" />
            </div>
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove row ${i + 1}`} onClick={() => draft.set(rows.filter((_, j) => j !== i))}>
              <Trash2Icon />
            </Button>
          </div>
        ))}
      </div>
      <div>
        <Button type="button" variant="outline" onClick={() => draft.set([...rows, emptyAssumed])}>
          <PlusIcon />
          Add a category
        </Button>
      </div>
    </SettingShell>
  );
}
