import type { Transaction } from "@flowless/db";
import { todayIn } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { organizationTimeZone } from "../../kernel/regional";
import { servicePointsOf, type HeldPeriod } from "../accounts";
import { customerOutcomes, type CustomerReadingOutcome } from "./disagreement";
import { currentMeterOf } from "./final-reading";
import { queryReadings, type ReadingView } from "./reads";
import { recordReading } from "./readings";
import { disagreementOfReading } from "./disagreement";

/*
 * What the customer portal reads and writes in Metering (Phase 9 P4: M-03, M-11, U-01). Every function takes the viewer's account
 * scopes from the portal (the accounts their customers hold or held and the periods) and shows nothing outside them. A customer
 * sees plain words ("received", "under review", the outcome), never a flag, a status of "voided" or "superseded", or the
 * technician's reading.
 */

export interface CustomerScope {
  accountId: string;
  /** Whether one of the viewer's customers holds the account now. */
  current: boolean;
  periods: readonly HeldPeriod[];
}

/** Holder periods are organization dates, so the reading's date is too (NF-33). */
const inPeriods = (periods: readonly HeldPeriod[], day: string) => periods.some((p) => day >= p.validFrom && (p.validTo === null || day < p.validTo));

export interface CustomerMeter {
  accountId: string;
  meterId: string;
  servicePointId: string;
  dialDigits: number;
  /** The last reading that stands for billing (cleared), read-only. */
  lastReading: { value: number; readAt: Date; units: number | null; by: "meter_reader" | "you" | "utility" } | null;
}

const bySource = (r: ReadingView): "meter_reader" | "you" | "utility" => (r.source === "customer" ? "you" : r.source === "technician" ? "meter_reader" : "utility");

/** The customer meters installed now on the accounts the viewer holds now, each with its last reading that stands for billing. */
export async function customerMeters(tx: Transaction, scopes: readonly CustomerScope[]): Promise<CustomerMeter[]> {
  const out: CustomerMeter[] = [];
  for (const scope of scopes) {
    if (!scope.current) continue;
    for (const sp of await servicePointsOf(tx, scope.accountId)) {
      const m = await currentMeterOf(tx, sp.servicePointId);
      if (!m) continue;
      const [last] = await queryReadings(tx, { where: [sql`r.meter_id = ${m.meterId}`, sql`r.source <> 'estimate' and s.status = 'valid' and s.cleared`], limit: 1 });
      out.push({ accountId: scope.accountId, meterId: m.meterId, servicePointId: sp.servicePointId, dialDigits: m.dialDigits, lastReading: last ? { value: last.value, readAt: last.readAt, units: last.units, by: bySource(last) } : null });
    }
  }
  return out;
}

export interface CustomerReadingRow {
  id: string;
  accountId: string;
  meterId: string;
  value: number;
  readAt: Date;
  recordedAt: Date;
  /** The photo the customer sent (their own). */
  photoFileId: string | null;
  outcome: CustomerReadingOutcome;
}

/** The readings customers sent for these accounts, within the periods the viewer held them, newest first. */
export async function customerReadings(tx: Transaction, scopes: readonly CustomerScope[], f: { accountId?: string; limit?: number } = {}): Promise<CustomerReadingRow[]> {
  const wanted = scopes.filter((s) => !f.accountId || s.accountId === f.accountId);
  if (wanted.length === 0) return [];
  const rows = await queryReadings(tx, {
    where: [sql`r.source = 'customer'`, sql`r.account_id in (${sql.join(wanted.map((s) => sql`${s.accountId}`), sql`, `)})`],
    limit: f.limit ?? 50,
  });
  const timeZone = await organizationTimeZone(tx);
  const mine = rows.filter((r) => r.accountId && inPeriods(wanted.find((s) => s.accountId === r.accountId)!.periods, todayIn(timeZone, r.readAt)));
  const outcomes = await customerOutcomes(tx, mine);
  return mine.map((r) => ({ id: r.id, accountId: r.accountId!, meterId: r.meterId, value: r.value, readAt: r.readAt, recordedAt: r.recordedAt, photoFileId: r.photoFileId, outcome: outcomes.get(r.id)! }));
}

export interface SubmitInput {
  /** Minted by the device: repeating it returns the same reading. */
  id: string;
  accountId: string;
  meterId: string;
  value: number;
  readAt: Date;
  photoFileId?: string | undefined;
  note?: string;
  /** The cycle the reading belongs to when it is not the month it was read in: a bill dispute names the disputed bill's service period start. */
  cycleDate?: string;
  dispute?: { priority: "high" | "normal"; billId: string };
}

/**
 * A customer's reading of a meter they hold now, recorded with source `customer` (never billed by itself: a reading that stands
 * beside a technician's is compared with it, see recordReading). The meter must be the one installed at one of the account's
 * service points; anything else is NOT_FOUND, like an unknown id.
 */
export async function submitCustomerReading(env: ActionEnv, scopes: readonly CustomerScope[], input: SubmitInput) {
  const scope = scopes.find((s) => s.accountId === input.accountId && s.current);
  const meters = scope ? await customerMeters(env.tx, [scope]) : [];
  if (!scope || !meters.some((m) => m.meterId === input.meterId)) throw new TRPCError({ code: "NOT_FOUND", message: "That meter was not found" });
  const { reading, replayed } = await recordReading(
    env,
    { id: input.id, meterId: input.meterId, value: input.value, readAt: input.readAt, quality: "good", note: input.note ?? "", rolloverConfirmed: false, ...(input.photoFileId ? { photoFileId: input.photoFileId } : {}) },
    { source: "customer", ...(input.cycleDate ? { cycleDate: input.cycleDate } : {}), ...(input.dispute ? { dispute: { origin: "bill_dispute" as const, priority: input.dispute.priority, billId: input.dispute.billId } } : {}) },
  );
  const outcome = (await customerOutcomes(env.tx, [reading])).get(reading.id)!;
  const c = await disagreementOfReading(env.tx, reading.id);
  return { reading, replayed, outcome, reference: c?.reference ?? null, caseId: c?.id ?? null };
}
