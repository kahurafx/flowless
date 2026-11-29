import { z } from "zod";
import { defineWorkKind, type WorkKindDef } from "../../kernel/work";
import { bulkReadingCompleted, disconnectionCompleted, meterChangeCompleted, meterInstallationCompleted, reconnectionCompleted } from "./events";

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
 * What a technician records at a bulk or master meter (M-12): the dial, the confirmation that it went round when it
 * did, and notes. The job's asset is the meter's service point; Work Orders knows nothing of the meter.
 */
export const bulkReadingCapture = z.object({
  dial,
  rollover: z.boolean().optional(),
  notes: z.string().trim().max(1000).default(""),
});

/** How the supply was cut (D-03). Outcome `done` of the job means it was; anything else means it was not. */
export const disconnectionCapture = z.object({
  method: z.enum(["valve_closed", "line_plugged", "meter_removed", "other"]),
  /**
   * The dial when the supply was cut, for the final bill (B-12): a number, or the dial with the technician's
   * confirmation that it went round. The app sends the object. Missing for a metered account does not block the
   * completion; Billing records the final bill as pending (no dial).
   */
  finalReading: z.union([dial, z.object({ dial, rollover: z.boolean().optional() })]).optional(),
  notes: z.string().trim().max(2000).default(""),
});

export const reconnectionCapture = z.object({
  /** The dial found when the supply was restored (B-12): a moved dial opens a suspected illegal consumption case. */
  dialFound: z.union([dial, z.object({ dial, rollover: z.boolean().optional() })]).optional(),
  /** The first version of this capture called it `reading`; still accepted. */
  reading: dial.optional(),
  notes: z.string().trim().max(2000).default(""),
});

/** What an inspection for a suspected illegal connection found. */
export const illegalConnectionCapture = z.object({
  finding: z.enum(["none", "bypass", "tampered_meter", "unauthorised_connection", "other"]),
  notes: z.string().trim().min(1, "Describe what was found").max(2000),
});

/** What a dispute inspection (D-04) found; the dispute case (N6) is built on it. */
export const disputeInspectionCapture = z.object({
  finding: z.string().trim().min(1, "Record the finding").max(2000),
  meterReading: dial.optional(),
  meterCondition: z.enum(["working", "faulty", "missing", "not_inspected"]).default("not_inspected"),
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
    evidence: { gps: true },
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
    evidence: { gps: true },
    completionEvent: meterChangeCompleted,
    slaHours: 72,
  }),
  // M-12: raised by Metering's bulk schedule (or by the office); Metering records the reading from the completion event.
  // Outcome `done` of the job means the meter was read.
  defineWorkKind({
    key: "bulk_reading",
    module: "work-orders",
    label: "Bulk meter reading",
    target: "asset",
    review: "optional",
    tier: "full",
    gis: "none",
    capture: bulkReadingCapture,
    captureOnlyWhenDone: true,
    evidence: { gps: true },
    completionEvent: bulkReadingCompleted,
    slaHours: 24,
  }),
  // Phase 10 N5 (D-03): the supply is cut or restored at a service point; Accounts applies it from the completion event.
  defineWorkKind({
    key: "disconnection",
    module: "work-orders",
    label: "Disconnection",
    target: "asset",
    review: "none",
    tier: "full",
    gis: "none",
    capture: disconnectionCapture,
    evidence: { photos: 1, gps: true },
    completionEvent: disconnectionCompleted,
    slaHours: 48,
  }),
  defineWorkKind({
    key: "reconnection",
    module: "work-orders",
    label: "Reconnection",
    target: "asset",
    review: "none",
    tier: "full",
    gis: "none",
    capture: reconnectionCapture,
    evidence: { gps: true },
    completionEvent: reconnectionCompleted,
    defaultPriority: "high",
    slaHours: 24,
  }),
  defineWorkKind({
    key: "illegal_connection",
    module: "work-orders",
    label: "Illegal connection inspection",
    target: "asset",
    review: "required",
    tier: "full",
    gis: "none",
    capture: illegalConnectionCapture,
    evidence: { photos: 1, gps: true },
    slaHours: 120,
  }),
  defineWorkKind({
    key: "dispute_inspection",
    module: "work-orders",
    label: "Dispute inspection",
    target: "asset",
    review: "required",
    tier: "full",
    gis: "none",
    capture: disputeInspectionCapture,
    evidence: { photos: 1, gps: true },
    slaHours: 96,
  }),
];
