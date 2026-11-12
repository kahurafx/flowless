import { STAGE_ACTIONS, type StageAction } from "@flowless/shared-types";
import type { FormResult } from "./account-settings";
import { amountText, parseAmount } from "./money-input";
import { POLICY_KEYS, summarizePolicy } from "./policy-settings";

/*
 * The Collections settings forms (D-01, D-02): the staged rules and the commitment kinds are lists, so they have their own
 * mappers; the reconnection fee and the imported-arrears switch are ordinary `POLICY_SPECS` fields. The API validates
 * again with each setting's own schema, so these only keep a bad value from being sent.
 */

export const COLLECTIONS_KEYS = [POLICY_KEYS.collectionsRules, POLICY_KEYS.collectionsCommitments, POLICY_KEYS.collectionsReconnection, POLICY_KEYS.collectionsImported] as const;

const KEY_PATTERN = /^[a-z0-9_-]+$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/* ---------- collections.rules ---------- */

export interface StageRow {
  key: string;
  name: string;
  action: StageAction;
  minDaysOverdue: string;
  /** Money text in the organization's currency. */
  minBalance: string;
  repeatAfterDays: string;
  template: string;
  categoryIds: string[];
}
export interface RulesForm {
  enabled: boolean;
  stages: StageRow[];
}

export const emptyStage = (): StageRow => ({ key: "", name: "", action: "reminder", minDaysOverdue: "7", minBalance: "1.00", repeatAfterDays: "14", template: "", categoryIds: [] });

export function rulesToForm(value: unknown, currency: string): RulesForm {
  const v = isObject(value) ? value : {};
  const stages = Array.isArray(v.stages) ? v.stages : [];
  return {
    enabled: v.enabled === true,
    stages: stages.filter(isObject).map((s) => ({
      key: String(s.key ?? ""),
      name: String(s.name ?? ""),
      action: STAGE_ACTIONS.find((a) => a === s.action) ?? "reminder",
      minDaysOverdue: String(s.minDaysOverdue ?? "0"),
      minBalance: typeof s.minBalance === "string" && /^\d+$/.test(s.minBalance) ? amountText(BigInt(s.minBalance), currency) : "1.00",
      repeatAfterDays: String(s.repeatAfterDays ?? "14"),
      template: typeof s.template === "string" ? s.template : "",
      categoryIds: Array.isArray(s.categoryIds) ? s.categoryIds.filter((c): c is string => typeof c === "string") : [],
    })),
  };
}

const wholeNumber = (text: string, min: number, max: number): number | null => {
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

export function rulesFromForm(form: RulesForm, currency: string): FormResult<unknown> {
  const problems: string[] = [];
  const seen = new Set<string>();
  const stages = form.stages.map((s, i) => {
    const label = `Stage ${i + 1}`;
    const key = s.key.trim();
    if (!KEY_PATTERN.test(key) || key.length > 40) problems.push(`${label}: the key is lower-case letters, digits, dash or underscore (up to 40)`);
    if (s.name.trim() === "" || s.name.trim().length > 80) problems.push(`${label}: give it a name`);
    const days = wholeNumber(s.minDaysOverdue, 0, 3650);
    if (days === null) problems.push(`${label}: days overdue is a whole number from 0 to 3650`);
    const balance = parseAmount(s.minBalance, currency);
    if (balance === null) problems.push(`${label}: the minimum balance is an amount above zero, like 500.00`);
    const repeat = wholeNumber(s.repeatAfterDays, 0, 365);
    if (repeat === null) problems.push(`${label}: repeat after is a whole number of days from 0 to 365`);
    const id = `${key}:${[...s.categoryIds].sort().join(",")}`;
    if (seen.has(id)) problems.push(`${label}: key ${key} is listed twice for the same categories`);
    seen.add(id);
    return {
      key,
      name: s.name.trim(),
      action: s.action,
      minDaysOverdue: days ?? 0,
      minBalance: (balance ?? 1n).toString(),
      categoryIds: s.categoryIds,
      repeatAfterDays: repeat ?? 14,
      ...(s.template.trim() ? { template: s.template.trim() } : {}),
    };
  });
  if (stages.length > 30) problems.push("At most 30 stages");
  return problems.length ? { ok: false, problems } : { ok: true, value: { enabled: form.enabled, stages } };
}

/** The stages in the order the evaluator ranks them: by days overdue, so the editor can warn about a stage that sits below an earlier one. */
export function stageOrderWarnings(stages: readonly StageRow[]): string[] {
  const out: string[] = [];
  const general = stages.filter((s) => s.categoryIds.length === 0);
  general.forEach((s, i) => {
    const prev = general[i - 1];
    if (prev && Number(s.minDaysOverdue) < Number(prev.minDaysOverdue)) out.push(`"${s.name || s.key}" starts earlier (${s.minDaysOverdue} days) than "${prev.name || prev.key}" above it (${prev.minDaysOverdue} days). The account is placed by days, not by list order.`);
  });
  return out;
}

/* ---------- collections.commitments ---------- */

export interface KindRow {
  key: string;
  label: string;
  maxInstallments: string;
  maxSpanDays: string;
  active: boolean;
}
export interface CommitmentsForm {
  graceDays: string;
  kinds: KindRow[];
}

export const emptyKind = (): KindRow => ({ key: "", label: "", maxInstallments: "1", maxSpanDays: "30", active: true });

export function commitmentsToForm(value: unknown): CommitmentsForm {
  const v = isObject(value) ? value : {};
  const kinds = Array.isArray(v.kinds) ? v.kinds : [];
  return {
    graceDays: String(v.graceDays ?? 2),
    kinds: kinds.filter(isObject).map((k) => ({ key: String(k.key ?? ""), label: String(k.label ?? ""), maxInstallments: String(k.maxInstallments ?? 1), maxSpanDays: String(k.maxSpanDays ?? 30), active: k.active !== false })),
  };
}

export function commitmentsFromForm(form: CommitmentsForm): FormResult<unknown> {
  const problems: string[] = [];
  const grace = wholeNumber(form.graceDays, 0, 30);
  if (grace === null) problems.push("Grace days is a whole number from 0 to 30");
  if (form.kinds.length === 0) problems.push("Keep at least one kind of commitment");
  const keys = new Set<string>();
  const kinds = form.kinds.map((k, i) => {
    const label = `Kind ${i + 1}`;
    const key = k.key.trim();
    if (!KEY_PATTERN.test(key) || key.length > 40) problems.push(`${label}: the key is lower-case letters, digits, dash or underscore (up to 40)`);
    if (keys.has(key)) problems.push(`${label}: key ${key} is listed twice`);
    keys.add(key);
    if (k.label.trim() === "" || k.label.trim().length > 80) problems.push(`${label}: give it a name`);
    const max = wholeNumber(k.maxInstallments, 1, 60);
    if (max === null) problems.push(`${label}: installments is a whole number from 1 to 60 (1 is a single promise)`);
    const span = wholeNumber(k.maxSpanDays, 1, 1095);
    if (span === null) problems.push(`${label}: the span is a whole number of days from 1 to 1095`);
    return { key, label: k.label.trim(), maxInstallments: max ?? 1, maxSpanDays: span ?? 30, active: k.active };
  });
  return problems.length ? { ok: false, problems } : { ok: true, value: { graceDays: grace ?? 2, kinds } };
}

/* ---------- history lines ---------- */

/** A short line for the version history of one of the four settings. */
export function summarizeCollections(key: string, value: unknown): string {
  if (key === POLICY_KEYS.collectionsRules) {
    const v = isObject(value) ? value : {};
    const n = Array.isArray(v.stages) ? v.stages.length : 0;
    return `${v.enabled === true ? "Daily run on" : "Daily run off"}; ${n} stage${n === 1 ? "" : "s"}`;
  }
  if (key === POLICY_KEYS.collectionsCommitments) {
    const f = commitmentsToForm(value);
    return `${f.kinds.length} kind${f.kinds.length === 1 ? "" : "s"}; grace ${f.graceDays} day${f.graceDays === "1" ? "" : "s"}`;
  }
  if (key === POLICY_KEYS.collectionsImported) return isObject(value) && value.enabled === true ? "Imported arrears collected" : "Imported arrears not collected";
  return summarizePolicy(key, value);
}
