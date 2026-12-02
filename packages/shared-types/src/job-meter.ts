/*
 * The meter a reading job is about (M-12, W-03), so web and mobile can refuse a dial it cannot show before the job is
 * finished. Composed by the clients from Metering's reads; Work Orders knows nothing of meters.
 */

export type JobMeter = { serial: string; dialDigits: number };

type Installation = { meterId: string; installedAt: Date; removedAt: Date | null };

export type JobMeterReads = {
  /** `metering.installations.list` for the job's service point: newest first. */
  installations: (servicePointId: string) => Promise<readonly Installation[]>;
  /** `metering.meters.get`. */
  meter: (meterId: string) => Promise<{ serial: string; dialDigits: number; kind: string }>;
};

/**
 * The bulk or master meter a reading job's dial belongs to, or null when that is not certain: nothing installed, or the
 * meter on the point is not the one that was there when the job was raised (Metering applies no reading then, whatever
 * the dial), or a customer meter. Null means the dial's width is not checked. Throws when a read fails.
 */
export async function readJobMeter(reads: JobMeterReads, job: { servicePointId: string; raisedAt: Date }): Promise<JobMeter | null> {
  const [newest] = await reads.installations(job.servicePointId);
  if (!newest || newest.removedAt !== null || newest.installedAt.getTime() > job.raisedAt.getTime()) return null;
  const { serial, dialDigits, kind } = await reads.meter(newest.meterId);
  return kind === "customer" ? null : { serial, dialDigits };
}

/**
 * Why this meter cannot show what was typed, or null. By value, as the server judges it (leading zeros are harmless).
 * Text that is not whole digits is left to the form's own check.
 */
export function jobDialProblem(meter: JobMeter, text: string): string | null {
  const dial = text.trim();
  if (!/^\d+$/.test(dial) || Number(dial) < 10 ** meter.dialDigits) return null;
  return `The dial of meter ${meter.serial} has ${meter.dialDigits} digits, so it cannot show ${dial}.`;
}

/**
 * The job kinds whose dial becomes a meter reading with the job's uploaded photo as its evidence (M-04): a meter installation
 * (initial reading), meter change (final and initial; one photo covers both, a second is taken for the new meter), bulk reading
 * and disconnection (final reading). A reconnection's dial found is compared in Billing and is not a reading, so the photo rule
 * does not apply to it.
 */
export const JOB_DIAL_PHOTO_KINDS: readonly string[] = ["meter_installation", "meter_change", "bulk_reading", "disconnection"];
