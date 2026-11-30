import {
  jobDialProblem,
  MAX_DIAL_DIGITS,
  NOT_DONE_READING_LABEL,
  parseDialValue,
  splitFlags,
  validateReadingEntry,
  type JobMeter,
  type WorkOrderOutcome,
  type WorkOrderStatus,
} from "@flowless/shared-types";
import { approxMetres, sortKey, titleCase } from "./format";
import type { RoundTask } from "./readings";
import type { AppNode, JobAsset, LatLng, WorkKind, WorkOrder } from "./types";

/* ---------- labels ---------- */

const KIND_SHORT: Record<string, string> = {
  leak: "Leak",
  leak_survey: "Leak survey",
  valve_replacement: "Valve replacement",
  valve_exercise: "Valve exercising",
  flushing: "Flushing",
  inspection: "Inspection",
  prv_adjustment: "PRV adjustment",
  facility_service: "Facility service",
  asset_capture: "New asset",
  connection_capture: "New connection",
  asset_update: "Fix a record",
  repair: "Repair",
  bulk_reading: "Meter reading",
  inspection_general: "Inspection",
  survey: "Survey",
};
/** Kinds are strings (a module can add one without an app update), so an unknown one still gets a label. */
export const kindShort = (key: string) => KIND_SHORT[key] ?? titleCase(key);

/** The API sends user ids and no directory of names, so people are "You", "Unassigned" or "A teammate". */
export const personName = (id: string | null | undefined, me: string) => (!id ? "Unassigned" : id === me ? "You" : "A teammate");

export const kindInfo =(kinds: readonly WorkKind[], key: string) => kinds.find((k) => k.key === key);

const OUTCOME_LABEL: Record<WorkOrderOutcome, string> = { done: "Job done", partial: "Partly done", no_fault: "No fault found" };

/** The result in words. A `captureOnlyWhenDone` kind (a reading job, M-12) never claims a fault search, or a reading that wasn't taken. */
export const outcomeLabel = (outcome: WorkOrderOutcome, kind: Pick<WorkKind, "captureOnlyWhenDone"> | undefined) =>
  (kind?.captureOnlyWhenDone ? NOT_DONE_READING_LABEL[outcome] : undefined) ?? OUTCOME_LABEL[outcome];
export const HOLD_REASONS = ["Can't get access", "Parts or tools needed", "Needs an engineer", "Safety concern", "Other"];

export type Tone = "neutral" | "info" | "ok" | "warn" | "danger";
export const STATUS_PILL: Record<WorkOrderStatus, { label: string; tone: Tone }> = {
  pending: { label: "Not started", tone: "neutral" },
  in_progress: { label: "In progress", tone: "info" },
  blocked: { label: "On hold", tone: "warn" },
  submitted: { label: "Awaiting approval", tone: "info" },
  completed: { label: "Completed", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

/* ---------- job helpers ---------- */

export const isOpenOrder = (o: Pick<WorkOrder, "status">) => o.status !== "completed" && o.status !== "cancelled";
export const isActive = (o: Pick<WorkOrder, "status">) => o.status === "pending" || o.status === "in_progress" || o.status === "blocked";

/** Everything a person might remember a job by. A blank search matches all. */
export function matchesOrder(o: WorkOrder, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || [o.title, o.code, kindShort(o.kind), o.locationNote, o.description, ...o.assets.map((a) => a.name)].some((t) => t?.toLowerCase().includes(q));
}

export const jobProgress = (o: Pick<WorkOrder, "assets">) => ({ done: o.assets.filter((a) => a.status === "done").length, total: o.assets.length });

export type OutcomeOption = { outcome: WorkOrderOutcome; disabled?: boolean; hint?: string };

/**
 * What the person can claim when finishing. A route job (valve exercising, target "assets") can only
 * be "done" once every asset is; "partly done" is always open to it. Other jobs are done or found to
 * have no fault.
 */
export function finishOutcomes(order: Pick<WorkOrder, "assets">, info: Pick<WorkKind, "target"> | undefined): OutcomeOption[] {
  if (info?.target === "assets") {
    const { done, total } = jobProgress(order);
    const open = total - done;
    return [{ outcome: "done", disabled: open > 0, hint: open > 0 ? `${open} asset${open === 1 ? "" : "s"} still to do` : undefined }, { outcome: "partial" }];
  }
  return [{ outcome: "done" }, { outcome: "no_fault" }];
}

/** Which log an asset on a job is finished with. Null means this kind of job has no one-tap record for it. */
export function assetAction(kindKey: string, assetType: string | null): "inspect" | "valve" | null {
  if (assetType === "valve" && (kindKey === "valve_exercise" || kindKey === "valve_replacement")) return "valve";
  if (kindKey === "inspection" || kindKey === "facility_service" || kindKey === "prv_adjustment" || kindKey === "inspection_general") return "inspect";
  return null;
}

/** Whether this kind of job puts its network work on the job's branch `wo-<code>` (logs, edits and creates). */
export const usesJobBranch = (info: Pick<WorkKind, "gis"> | undefined) => !!info && info.gis !== "none";

export type { JobAsset };

/* ---------- completion data (W-03) ---------- */

export type CaptureField = {
  key: string;
  label: string;
  required: boolean;
  multiline?: boolean;
  placeholder?: string;
  /** `text` (default), `select` (one of `options`) or `dial` (a meter dial reading, sent as `{ dial, rollover? }` unless `flat`). */
  type?: "text" | "select" | "dial";
  options?: { value: string; label: string }[];
  hint?: string;
  /** A dial that B-12 makes mandatory for a METERED account only: required when the cached round shows a meter at the job's service point, otherwise optional. */
  requiredWhenMetered?: boolean;
  /**
   * A dial the kind takes as a plain number under this key, with `rollover` beside it. The job's meter is not on a reading
   * round, so the phone knows no last reading and the "went round" switch is always offered; the digit count is known only
   * from the job meter cache (`lib/job-meters.ts`).
   */
  flat?: boolean;
  /** The server's limit for a text field, when it is under 2000. */
  maxLength?: number;
};

/** The "dial went round" answer for a dial field is kept next to it in the same map. */
export const rolloverKey = (fieldKey: string) => `${fieldKey}.rollover`;

/**
 * The completion data a kind collects. The API lists only that a kind has a capture (`hasCapture`),
 * not its shape, so the forms the app knows are here. The server checks the values against the
 * kind's schema either way.
 */
export const CAPTURE_FIELDS: Record<string, CaptureField[]> = {
  repair: [
    { key: "workDone", label: "What was done", required: true, multiline: true, placeholder: "The repair, in a sentence or two" },
    { key: "materials", label: "Materials used", required: false, multiline: true, placeholder: "Fittings, lengths of pipe…" },
  ],
  survey: [{ key: "summary", label: "What the survey found", required: true, multiline: true }],
  // M-12: a bulk or master meter. The server validates the dial against the meter and holds a doubtful one for review.
  bulk_reading: [
    { key: "dial", label: "Dial reading", required: true, type: "dial", flat: true, hint: "The whole number on the dial. The office checks it against the last reading." },
    { key: "notes", label: "Meter notes", required: false, multiline: true, maxLength: 1000 },
  ],
  // B-12: the final dial is billed with the disconnection; the dial found at reconnection is compared with it.
  disconnection: [
    {
      key: "method",
      label: "How the supply was cut",
      required: true,
      type: "select",
      options: [
        { value: "valve_closed", label: "Valve closed" },
        { value: "line_plugged", label: "Line plugged" },
        { value: "meter_removed", label: "Meter removed" },
        { value: "other", label: "Other" },
      ],
    },
    { key: "finalReading", label: "Final dial reading", required: false, requiredWhenMetered: true, type: "dial", hint: "Read the meter before you leave. It is billed with the disconnection." },
    { key: "notes", label: "Notes", required: false, multiline: true },
  ],
  reconnection: [
    { key: "dialFound", label: "Dial found", required: false, type: "dial", hint: "Read the meter as you found it. A dial that moved since the disconnection is checked by the office." },
    { key: "notes", label: "Notes", required: false, multiline: true },
  ],
};

/** What the phone knows of the meter at the job's service point (the cached reading round), if anything. */
export type DialContext = Pick<RoundTask, "meter" | "previous" | "history"> | null | undefined;

export type DialCheck =
  | { ok: false; error: string }
  | {
      ok: true;
      value: number;
      /** A drop that could be the dial going round: the technician is asked (M-07). */
      needsRollover: boolean;
      blocking: string[];
    };

/**
 * The same entry checks as a meter reading visit, for a dial captured on a job (a final or found dial). Nothing is refused
 * beyond what cannot be a number: a doubtful dial is sent and the office reviews it (B-12); "did the dial go round" is the
 * only question asked.
 */
export function checkDial(task: DialContext, text: string, rolloverConfirmed: boolean, now: Date = new Date()): DialCheck {
  // An unknown meter gets the widest dial there is, so a real reading is never refused here.
  const digits = task?.meter?.dialDigits ?? MAX_DIAL_DIGITS;
  const parsed = parseDialValue(text, digits);
  if (!parsed.ok) return parsed;
  if (!task?.meter) return { ok: true, value: parsed.value, needsRollover: false, blocking: [] };
  const result = validateReadingEntry({
    value: parsed.value,
    readAt: now,
    dialDigits: digits,
    purpose: "final",
    rolloverConfirmed,
    previous: task.previous,
    next: null,
    history: task.history,
    sameDayDuplicate: false,
    inClosedPeriod: false,
  });
  return { ok: true, value: parsed.value, needsRollover: result.flags.includes("ROLLOVER_CANDIDATE") && !rolloverConfirmed, blocking: splitFlags(result.flags).blocking };
}

/** Whether a field must be filled in, given what the phone knows of the meter (B-12: the final dial is for metered accounts). */
export const fieldRequired = (f: CaptureField, task: DialContext) => f.required || (!!f.requiredWhenMetered && !!task?.meter);

/** Said under an optional final dial when the phone cannot tell whether the account is metered. */
export const unknownMeterHint = "The phone doesn't know if this service point has a meter. Without a dial the final bill waits for the office.";

const hasText = (v: string | undefined) => !!v && v.trim() !== "";

/**
 * The kind to ask completion data of for this result: none for a `captureOnlyWhenDone` kind whose work was not done (the
 * action's note says why). The server skips the check only when no capture at all is sent.
 */
export const captureKind = <K extends Pick<WorkKind, "captureOnlyWhenDone">>(kind: K | undefined, outcome: WorkOrderOutcome) =>
  kind?.captureOnlyWhenDone && outcome !== "done" ? undefined : kind;

/** The meter to check a dial field against: the cached round's, never for a `flat` dial. */
export const dialMeter = (f: CaptureField, task: DialContext) => (f.flat ? null : task);

/** The person's answer that the meter on site is not the cached one, kept beside the dial like the rollover answer. */
export const otherMeterKey = (fieldKey: string) => `${fieldKey}.otherMeter`;

/**
 * Why the job's meter cannot show a `flat` dial, or null (M-12): unknown meter, a dial that fits, or the person saying the
 * meter on site is a different one (the cache can be older than a meter change; the office then checks the reading).
 */
export function jobMeterProblem(f: CaptureField, values: Record<string, string>, meter: JobMeter | null | undefined): string | null {
  if (!f.flat || !meter || values[otherMeterKey(f.key)] === "1") return null;
  return jobDialProblem(meter, values[f.key] ?? "");
}

export function captureProblem(kind: Pick<WorkKind, "key" | "hasCapture"> | undefined, values: Record<string, string>, dialTask?: DialContext, jobMeter?: JobMeter | null): string | null {
  if (!kind?.hasCapture) return null;
  const fields = CAPTURE_FIELDS[kind.key];
  if (!fields) return "This kind of job collects details the app can't take yet. Finish it on the web.";
  const missing = fields.find((f) => fieldRequired(f, dialTask) && !values[f.key]?.trim());
  if (missing) return `Fill in: ${missing.label.toLowerCase()}`;
  for (const f of fields) {
    if (f.type === "select" && hasText(values[f.key]) && !f.options?.some((o) => o.value === values[f.key])) return `Choose: ${f.label.toLowerCase()}`;
    if (f.type === "dial" && hasText(values[f.key])) {
      const checked = checkDial(dialMeter(f, dialTask), values[f.key]!, values[rolloverKey(f.key)] === "1");
      if (!checked.ok) return `${f.label}: ${checked.error}`;
      const tooWide = jobMeterProblem(f, values, jobMeter);
      if (tooWide) return `${f.label}: ${tooWide}`;
    }
  }
  return null;
}

/** The capture as the server's schema takes it: text as trimmed strings, a dial as `{ dial, rollover? }` or, `flat`, as a number with `rollover` beside it (left out when empty). */
export function captureValue(kind: Pick<WorkKind, "key" | "hasCapture"> | undefined, values: Record<string, string>, dialTask?: DialContext): Record<string, unknown> | undefined {
  const fields = kind?.hasCapture ? CAPTURE_FIELDS[kind.key] : undefined;
  if (!fields) return undefined;
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.type === "dial") {
      if (!hasText(values[f.key])) continue;
      const checked = checkDial(dialMeter(f, dialTask), values[f.key]!, values[rolloverKey(f.key)] === "1");
      if (!checked.ok) continue;
      const rollover = values[rolloverKey(f.key)] === "1" ? { rollover: true } : {};
      if (f.flat) Object.assign(out, { [f.key]: checked.value, ...rollover });
      else out[f.key] = { dial: checked.value, ...rollover };
      continue;
    }
    out[f.key] = (values[f.key] ?? "").trim();
  }
  return out;
}

/* ---------- ranking ---------- */

export const toLatLng = (p: { latitude: number; longitude: number }): LatLng => ({ lat: p.latitude, lng: p.longitude });
export const toGeoPoint = (p: LatLng) => ({ latitude: p.lat, longitude: p.lng });

export type RankedOrder = { order: WorkOrder; location: LatLng | null; distanceM: number | null };

/**
 * A job you've started comes first. Then priority. Within a priority, jobs we can place come first,
 * nearest to the technician; jobs with no position follow, soonest due first. Without a GPS fix
 * everything falls back to due date.
 */
export function rankOrders(orders: readonly WorkOrder[], nodes: readonly Pick<AppNode, "id" | "location">[], here: LatLng | null): RankedOrder[] {
  const rank = { urgent: 0, high: 1, normal: 2, low: 3 } as const;
  const withPlace = orders.map((order) => {
    const location = order.location ? toLatLng(order.location) : (nodes.find((n) => n.id === order.assetId)?.location ?? null);
    return { order, location, distanceM: here && location ? approxMetres(here, location) : null };
  });
  return withPlace.sort(
    (a, b) =>
      Number(b.order.status === "in_progress") - Number(a.order.status === "in_progress") ||
      rank[a.order.priority] - rank[b.order.priority] ||
      Number(a.distanceM === null) - Number(b.distanceM === null) ||
      (a.distanceM !== null && b.distanceM !== null ? a.distanceM - b.distanceM : sortKey(a.order.dueAt) - sortKey(b.order.dueAt)),
  );
}

export function dueLabel(due: Date | string, nowMs = Date.now()): { text: string; overdue: boolean } {
  const hours = Math.round((new Date(due).getTime() - nowMs) / 3_600_000);
  if (hours < 0) return { text: "Overdue", overdue: true };
  if (hours < 24) return { text: `Due in ${Math.max(hours, 1)} h`, overdue: false };
  return { text: `Due in ${Math.round(hours / 24)} d`, overdue: false };
}
