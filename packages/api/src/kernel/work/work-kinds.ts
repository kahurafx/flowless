import type { ModuleKey, WorkPriority } from "@flowless/shared-types";
import type { z } from "zod";
import type { EventDef } from "../events";

/** What a kind of job points at. "assets" is a route (valve exercising, meter reading). */
export type WorkKindTarget = "asset" | "assets" | "area" | "location" | "account";

export type { WorkPriority };

/**
 * One kind of job (W-01), contributed by the module that owns the work, adopted from
 * Majimap. Available while its module is licensed and, for tier "full", only with the
 * Work Orders module. Registered in code, never in the database: adding a kind is a
 * deploy, not a migration. Review and SLA are defaults an organization can override in
 * the configuration store (K-10).
 */
export interface WorkKindDef {
  /** Stable key stored on the job: lower_snake_case, unique across every module. */
  readonly key: string;
  readonly module: ModuleKey;
  readonly label: string;
  readonly target: WorkKindTarget;
  /** Whether finishing the job needs a second person's approval. */
  readonly review: "none" | "optional" | "required";
  readonly tier: "basic" | "full";
  /** What the job does to network data, so reviewers know what to look at. */
  readonly gis: "none" | "logs" | "edits" | "creates";
  /** May the person in the field raise this kind for something they found? */
  readonly selfRaise?: boolean;
  /** What completing the job records (W-03), e.g. a meter serial and its first reading. */
  readonly capture?: z.ZodType<unknown>;
  /**
   * The capture is what doing the job produces (a meter reading), so a job closed `partial` or `no_fault` may be
   * finished without it. Capture data that is sent is checked either way.
   */
  readonly captureOnlyWhenDone?: boolean;
  /** Evidence required to complete: at least `photos` photos, and a GPS fix (W-02). */
  readonly evidence?: { photos?: number; gps?: boolean };
  /** Published on the outbox when a job of this kind completes (W-03), with its capture. */
  readonly completionEvent?: EventDef<unknown>;
  /**
   * A bulk kind (W-01): raised for a whole DMA by `workOrders.createBulk`, one parent job split into parts for field
   * staff, never by plain `create`. `hint` is what the screen tells the supervisor. `roster` marks a kind whose parts
   * carry a list of things to visit; the module that owns that list must publish it through a port (none yet), so
   * `createBulk` refuses such a kind until one is registered.
   */
  readonly bulk?: { readonly hint: string; readonly roster?: "customers" };
  readonly defaultPriority?: WorkPriority;
  readonly slaHours?: number;
}

export function defineWorkKind(def: WorkKindDef): WorkKindDef {
  return def;
}
