import type { Transaction } from "@flowless/db";
import { uploadedPhotoIds } from "../../kernel/file-subjects";
import { serviceJobCommandId } from "../accounts";
import { jobSubject } from "../work-orders";
import { derivedId } from "./outcomes";

/*
 * Readings made from field jobs (M-04, W-01, W-03). Their ids derive from the work order, so the same derivation answers
 * "is this reading that job's?": a photo uploaded on a job is evidence of the readings made from it, and of no other.
 * `reading.photo_file_id` is client-supplied; this link is what makes a work order's file trustworthy on a reading.
 */

/** The reading of a meter installation (`initial`), meter change (`final`, `initial`) or bulk reading (`reading`) job. */
export const jobReadingId = (workOrderId: string, step: "initial" | "final" | "reading") => derivedId(`work_order:${workOrderId}:${step}`);

/** The final reading of a disconnection event (B-12). `entered`: the dial the office corrected when it issued the pending bill. */
export const finalReadingId = (eventId: string, entered?: { dial: number; rollover: boolean }) =>
  derivedId(entered ? `final-reading:${eventId}:${entered.dial}:${entered.rollover ? 1 : 0}` : `final-reading:${eventId}`);

/** The uploaded photos of a job, first uploaded first. */
export const jobPhotos = (tx: Transaction, workOrderId: string) => uploadedPhotoIds(tx, "work_order", workOrderId);

/** Whether this reading was made from this job: the job is on the reading's service point and the reading's id derives from it. */
export async function isReadingOfJob(tx: Transaction, workOrderId: string, reading: { id: string; servicePointId: string; value: number; readerUserId: string | null }): Promise<boolean> {
  const job = await jobSubject(tx, workOrderId);
  if (!job || job.assetModule !== "accounts" || job.assetId !== reading.servicePointId) return false;
  const ids = (): string[] => {
    switch (job.kind) {
      // The system records these (no reader): a reading a person typed under the derived id is not the job's.
      case "meter_installation":
        return reading.readerUserId === null ? [jobReadingId(workOrderId, "initial")] : [];
      case "meter_change":
        return reading.readerUserId === null ? [jobReadingId(workOrderId, "final"), jobReadingId(workOrderId, "initial")] : [];
      case "bulk_reading":
        return [jobReadingId(workOrderId, "reading")];
      case "disconnection": {
        const event = serviceJobCommandId(workOrderId);
        return [finalReadingId(event), finalReadingId(event, { dial: reading.value, rollover: false }), finalReadingId(event, { dial: reading.value, rollover: true })];
      }
      default:
        return [];
    }
  };
  return ids().includes(reading.id);
}
