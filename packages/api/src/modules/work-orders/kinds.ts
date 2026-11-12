import { z } from "zod";
import { defineWorkKind, type WorkKindDef } from "../../kernel/work";
import { meterChangeCompleted, meterInstallationCompleted } from "./events";

const dial = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const serial = z.string().trim().min(1, "Enter the meter serial").max(64);

/** What a technician records when a meter is installed (W-03): the serial and its first reading. */
export const meterInstallationCapture = z.object({
  serial,
  initialReading: dial,
  notes: z.string().trim().max(2000).default(""),
});

/** What a technician records when a meter is changed: both serials, both readings and what became of the old meter. */
export const meterChangeCapture = z.object({
  oldSerial: serial,
  newSerial: serial,
  finalReading: dial,
  initialReading: dial,
  reason: z.string().trim().min(1, "Say why the meter was changed").max(500),
  /** `return`: the old meter is serviceable and goes back to a store; `faulty`: it is retired. */
  oldMeter: z.enum(["return", "faulty"]).default("return"),
  /** The store the old meter is handed in to; without one it stays in the technician's custody until returned. */
  storeId: z.uuid().optional(),
  notes: z.string().trim().max(2000).default(""),
});

/**
 * The Work Orders module's own kinds (W-01): generic field work, available with the Work
 * Orders module (tier full). Completing one publishes `work_order.completed`; GIS,
 * Metering and the rest register their own kinds when they ship.
 */
export const WORK_ORDER_KINDS: readonly WorkKindDef[] = [
  defineWorkKind({
    key: "repair",
    module: "work-orders",
    label: "Repair",
    target: "asset",
    review: "optional",
    tier: "full",
    gis: "none",
    selfRaise: true,
    capture: z.object({ workDone: z.string().trim().min(1, "Say what was done"), materials: z.string().trim().max(2000).default("") }),
    evidence: { photos: 1, gps: true },
    defaultPriority: "high",
    slaHours: 72,
  }),
  defineWorkKind({
    key: "inspection_general",
    module: "work-orders",
    label: "Inspection",
    target: "asset",
    review: "none",
    tier: "full",
    gis: "none",
    selfRaise: true,
    slaHours: 168,
  }),
  defineWorkKind({
    key: "survey",
    module: "work-orders",
    label: "Survey",
    target: "area",
    review: "required",
    tier: "full",
    gis: "none",
    capture: z.object({ summary: z.string().trim().min(1, "Summarize what the survey found") }),
    slaHours: 336,
  }),
  // The office raises these on a service point (Accounts resolves it, module `accounts`).
  defineWorkKind({
    key: "meter_installation",
    module: "work-orders",
    label: "Meter installation",
    target: "asset",
    review: "optional",
    tier: "full",
    gis: "none",
    capture: meterInstallationCapture,
    evidence: { photos: 1, gps: true },
    completionEvent: meterInstallationCompleted,
    slaHours: 72,
  }),
  defineWorkKind({
    key: "meter_change",
    module: "work-orders",
    label: "Meter change",
    target: "asset",
    review: "optional",
    tier: "full",
    gis: "none",
    capture: meterChangeCapture,
    evidence: { photos: 1, gps: true },
    completionEvent: meterChangeCompleted,
    slaHours: 72,
  }),
];
