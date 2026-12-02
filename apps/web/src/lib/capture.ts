/* A work kind's completion data as the web form holds it (text per field) and as the API takes it (W-03). */

import { JOB_DIAL_PHOTO_KINDS, jobDialProblem, type JobMeter } from "@flowless/shared-types";
import { parseDial } from "./metering-view";

export interface CaptureField {
  type?: string;
  maxLength?: number;
  enum?: string[];
  default?: unknown;
  format?: string;
  pattern?: string;
  anyOf?: CaptureField[];
  properties?: Record<string, unknown>;
}
/** The kind's capture as JSON Schema (`workOrders.kinds`). */
export interface CaptureSchema {
  properties?: Record<string, CaptureField>;
  required?: string[];
}

/** A dial the API takes as `{ dial, rollover? }` (or a bare number): recognised by its shape, never by its name. */
export const isDial = (field: CaptureField) => field.anyOf?.some((option) => option.properties?.dial !== undefined) ?? false;

/** Whether the field takes digits. Every whole-number capture field is a meter dial. */
export const isWholeNumber = (field: CaptureField) => field.type === "integer" || isDial(field);

/** Where the form keeps a dial's "went round" tick: not a name a capture field can have. */
export const rolloverKey = (key: string) => `${key}::rollover`;

export const humanize = (key: string) =>
  key
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

/** The fields the form offers. `reading` is the first name of `dialFound`: still accepted by the API, not asked twice. */
export const captureFields = (schema: CaptureSchema): [string, CaptureField][] =>
  Object.entries(schema.properties ?? {}).filter(([key]) => !(key === "reading" && schema.properties?.dialFound));

/**
 * Why the form can't be sent yet, in words, or null. The server checks it all again. `meter` is the meter a reading job's
 * dial belongs to, when it is known (M-12): a dial it cannot show is refused. Pass it only for a kind whose every dial is
 * that meter's.
 */
export function captureProblem(schema: CaptureSchema, value: Record<string, string>, meter?: JobMeter | null): string | null {
  for (const [key, field] of captureFields(schema)) {
    if (field.type === "boolean") continue;
    const raw = (value[key] ?? "").trim();
    if (raw === "") {
      if (schema.required?.includes(key)) return `${field.enum ? "Choose" : "Fill in"}: ${humanize(key).toLowerCase()}`;
      continue;
    }
    if (isWholeNumber(field)) {
      const dial = parseDial(raw);
      if (!dial.ok) return `${humanize(key)}: ${dial.problem}`;
      const tooWide = meter ? jobDialProblem(meter, raw) : null;
      if (tooWide) return `${tooWide} Check the number and the meter's serial. If the meter has been changed, reload this page.`;
    }
    if (field.format === "uuid" && field.pattern && !new RegExp(field.pattern).test(raw)) {
      return `${humanize(key)}: enter the full id, or leave it empty`;
    }
  }
  return null;
}

/** Whether finishing with this result sends completion data: a `captureOnlyWhenDone` kind asks for none unless the work was done. */
export const asksForCapture = (kind: { captureOnlyWhenDone: boolean } | null, outcome: string) => !(kind?.captureOnlyWhenDone && outcome !== "done");

/**
 * The captured values as the kind's schema types them (numbers stay numbers, a ticked box is true, a dial is
 * `{ dial, rollover? }`), with empty optional fields left out. An empty number is always left out, never read as 0.
 * Call it once `captureProblem` finds nothing.
 */
export function captureValue(schema: CaptureSchema, value: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).flatMap(([key, field]): [string, unknown][] => {
      const raw = (value[key] ?? "").trim();
      const required = schema.required?.includes(key) ?? false;
      if (field.type === "boolean") return raw === "true" || required ? [[key, raw === "true"]] : [];
      if (raw === "" && (!required || isWholeNumber(field))) return [];
      if (isDial(field)) return [[key, { dial: Number(raw), ...(value[rolloverKey(key)] === "true" ? { rollover: true } : {}) }]];
      return [[key, isWholeNumber(field) ? Number(raw) : raw]];
    }),
  );
}

/**
 * M-04: a job that records a dial needs a photo of it on the job while the reading photo rule is on. The job's photo is the
 * evidence of the readings made from it. Form validation only: the server does not refuse the job (it raises an exception for a
 * reading without a photo). Only the kinds whose dial becomes a reading (`JOB_DIAL_PHOTO_KINDS`): a reconnection's dial is not.
 * `photoRule` is false for a member who does not hold the rule. A kind whose own evidence already asks for photos is not asked twice.
 */
export function dialPhotoProblem(v: { kindKey: string | undefined; schema: CaptureSchema | null; value: Record<string, string>; photoRule: boolean; evidencePhotos: number; photosOnJob: number }): string | null {
  if (!v.schema || !v.kindKey || !JOB_DIAL_PHOTO_KINDS.includes(v.kindKey) || !v.photoRule || v.evidencePhotos >= 1 || v.photosOnJob >= 1) return null;
  const entered = captureFields(v.schema).some(([key, field]) => isWholeNumber(field) && (v.value[key] ?? "").trim() !== "");
  if (!entered) return null;
  return "Add a photo of the dial first, under Photos on this page. This organization needs a photo as the evidence of a meter reading.";
}
