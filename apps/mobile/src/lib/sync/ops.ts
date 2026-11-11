import type { AssetCondition, JunctionType, NodeType, PipeMaterial, ReadingOutcome, ReadingQuality, StructureType, WorkOrderOutcome } from "@flowless/shared-types";
import type { LatLng } from "../types";

/**
 * What the phone sends when it syncs: one entry per tRPC mutation, with the input as the API takes it
 * except that dates are ISO strings (the queue is stored as JSON; the transport turns them back into
 * `Date`s for superjson).
 *
 * Every op carries a client-minted uuid (the entity id or the event id). That is what makes a retried
 * sync safe: the server answers a repeat with `replayed` (or hands back the row it already has)
 * instead of doing it twice. Ops go up in the order they were made, because some depend on earlier
 * ones: a log must reach the server before it can be linked to a job, and a node before its photo.
 */
export type GeoPoint = { latitude: number; longitude: number };

export type Op =
  | { proc: "gis.logs.recordCondition"; input: { id: string; assetId: string; branch: string; condition: AssetCondition; note: string; recordedAt: string }; workOrderId?: string }
  | { proc: "gis.logs.recordValveState"; input: { id: string; valveId: string; branch: string; isOpen: boolean; note: string; changedAt: string }; workOrderId?: string }
  | {
      proc: "gis.nodes.create";
      input: {
        id: string;
        branch: string;
        type: NodeType;
        name: string;
        location: LatLng;
        condition: AssetCondition;
        isOpen: boolean | null;
        structureId: string | null;
        junction: { type: JunctionType; mainSizeMm: number; branchSizeMm: number | null } | null;
      };
      /**
       * The asset belongs to this job, so it goes on the job's branch. A job raised on this phone has
       * no code until it reaches the server, so the branch is asked for when this is sent and
       * `input.branch` is replaced.
       */
      workOrderId?: string;
    }
  | { proc: "gis.pipes.create"; input: { id: string; branch: string; fromNodeId: string; toNodeId: string; path: LatLng[]; material: PipeMaterial; diameterMm: number; condition: AssetCondition }; workOrderId?: string }
  | { proc: "gis.structures.create"; input: { id: string; branch: string; type: StructureType; name: string; location: LatLng; condition: AssetCondition }; workOrderId?: string }
  | { proc: "gis.connections.create"; input: { id: string; branch: string; connectionNumber: string; location: LatLng; pipeId: string | null }; workOrderId?: string }
  | {
      proc: "workOrders.create";
      input: {
        id: string;
        title: string;
        description: string;
        kind: string;
        assetId: string | null;
        areaId: string | null;
        location: GeoPoint | null;
        locationNote: string | null;
      };
    }
  | { proc: "workOrders.changeSet"; input: { workOrderId: string; occurredAt: string } }
  | { proc: "workOrders.addAsset"; input: { eventId: string; workOrderId: string; assetId: string; occurredAt: string } }
  | { proc: "workOrders.linkLog"; input: { eventId: string; workOrderId: string; logKind: "condition" | "valve"; logId: string; occurredAt: string } }
  | {
      proc: "workOrders.transition";
      input: {
        eventId: string;
        workOrderId: string;
        occurredAt: string;
        position?: GeoPoint;
        action:
          | { type: "resume" }
          | { type: "hold"; reason: string; note: string }
          /** `capture` is the kind's completion data (W-03), checked by the server against the kind's schema. */
          | { type: "complete" | "submit"; outcome: WorkOrderOutcome; note: string; capture?: Record<string, unknown> };
      };
    }
  | { proc: "workOrders.review"; input: { eventId: string; workOrderId: string; decision: "approve" | "return"; note: string; occurredAt: string } }
  | { proc: "workOrders.finalize"; input: { eventId: string; workOrderId: string; outcome: WorkOrderOutcome; note: string; occurredAt: string } }
  /** A reading entered on the dial (`readAt` and ids are minted on the phone, M-04). */
  | { proc: "metering.readings.record"; input: ReadingOpInput }
  /** One visit to a service point (M-06). `read_ok` carries the reading, whose id is minted too. */
  | {
      proc: "metering.attempts.record";
      input: {
        id: string;
        servicePointId: string;
        outcome: ReadingOutcome;
        tags: string[];
        note: string;
        photoFileId?: string;
        attemptedAt: string;
        cycleDate?: string;
        reading?: { id: string; value: number; readAt: string; quality: ReadingQuality; latitude?: number; longitude?: number; rolloverConfirmed: boolean };
      };
    }
  /** M-07: final reading on the old meter, initial on the new one, in one step. */
  | {
      proc: "metering.installations.replace";
      input: { id: string; oldMeterId: string; newMeterId: string; replacedAt: string; reason: string; finalReading: BoundaryOpInput; initialReading: BoundaryOpInput };
    }
  /** Three steps on the wire (announce, PUT the bytes, confirm), one op here. `path` is relative to the documents folder. */
  | {
      proc: "files.upload";
      input: {
        id: string;
        subjectKind: "work_order" | "gis_asset" | "reading" | "reading_attempt";
        subjectId: string;
        fileName: string;
        mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/heic" | "application/pdf";
        sizeBytes: number;
        path: string;
        position?: GeoPoint;
        capturedAt?: string;
      };
    };

export type ReadingOpInput = {
  id: string;
  meterId: string;
  value: number;
  readAt: string;
  source: "technician";
  quality: ReadingQuality;
  note: string;
  photoFileId?: string;
  latitude?: number;
  longitude?: number;
  rolloverConfirmed: boolean;
};
export type BoundaryOpInput = { id: string; value: number; quality: ReadingQuality; note: string; photoFileId?: string; latitude?: number; longitude?: number; rolloverConfirmed: boolean };

export type OpName = Op["proc"];

/**
 * How the server answered. Logs answer applied / unchanged / stale / replayed; work-order actions add
 * rejected (with a reason the person needs to see). Creates answer with the entity, which counts as applied.
 */
export type OpOutcome = { outcome: "applied" | "unchanged" | "stale" | "replayed" | "conflict" | "rejected"; reason?: string };

/**
 * Where a photo upload had got to (NF-14): the presigned target the server gave and whether the bytes are
 * already there. A resumed upload uses it instead of announcing again, unless the URL has expired.
 */
export type UploadResume = { url: string; headers: Record<string, string>; expiresAt: number; putDone: boolean };

/** What the queue lets a transport remember between tries of the same op. */
export type SendContext = {
  resume?: UploadResume | undefined;
  /** Save progress inside an op (an upload announced, or whose bytes are up) so a kill does not repeat it. */
  checkpoint: (resume: UploadResume) => void;
  now: () => number;
};

/**
 * Delivers one operation. Throwing means "didn't get through" (offline, timeout, 5xx): the op is retried.
 * A thrown `SyncFailure` says which kind; any other error is treated as a lost connection.
 */
export interface Transport {
  send(op: Op, ctx?: SendContext): Promise<OpOutcome>;
}

/**
 * Why an op did not get through. `connection`: the phone could not reach the server: stop the run, the next item
 * would fail the same way. `server`: the server answered with an error for this op (5xx, something it depends on has
 * not arrived): this item waits, independent items behind it may still go.
 */
export class SyncFailure extends Error {
  constructor(
    message: string,
    readonly kind: "connection" | "server",
  ) {
    super(message);
  }
}

export type SyncStatus = "queued" | "failed" | "applied" | "unchanged" | "stale" | "replayed" | "conflict" | "rejected" | "dropped";

/** How far an item got, kept with it so a kill or a failure in the middle resumes where it was. */
export type ItemProgress = {
  /** Ops the server has answered; they are not sent again. */
  opsDone: number;
  /** The worst answer among them, and its reason. */
  worst?: OpOutcome["outcome"];
  reason?: string;
  /** The upload in flight, for the op at `opsDone`. */
  upload?: UploadResume;
};

/** One thing the person did, with the ops that tell the server about it. The Sync screen lists these. */
export type SyncItem = {
  id: string;
  kind: "condition" | "valve" | "create" | "workorder" | "reading" | "attempt" | "meter";
  assetId: string | null;
  title: string;
  assetName: string;
  detail: string;
  at: string;
  status: SyncStatus;
  error?: string;
  ops?: Op[];
  reviewed?: boolean;
  /** Reading visits: the service point (a failure blocks only its own point) and the round task, so a pull never hides the visit. */
  key?: string;
  taskId?: string;
  /** Work-order items: the job, so the phone can clear it once the server has all of it. */
  workOrderId?: string;
  progress?: ItemProgress;
  /** Times the item has failed to get through. */
  tries?: number;
  /** When the server confirmed it (ISO), for pruning. */
  syncedAt?: string;
};
