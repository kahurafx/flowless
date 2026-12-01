import { balanceRun } from "@flowless/db/schema/nrw";
import type { ExceptionType } from "@flowless/shared-types";
import { asc, desc } from "drizzle-orm";
import type { ActionEnv } from "../../kernel/action-env";
import { areasById } from "../../kernel/areas";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { readSetting } from "../../kernel/config-store";
import { dmaMembership } from "../accounts";
import { bulkSchedule, dmasWithBulkMeters } from "../metering";
import { nrwScheduleSetting } from "./settings";
import { todayIn } from "@flowless/shared-types";
import { organizationTimeZone } from "../../kernel/regional";

/*
 * The exceptions NRW raises (X-02, NF-24), each with an age (from when it was raised), placed on the DMA's area so a limited member
 * sees their own, and resolved by itself the next time the condition no longer holds:
 *   NRW_BULK_READING_MISSING  a bulk meter's reading is past the due date of Metering's `bulkSchedule`        key nrw:bulk_missing:<meter>
 *   NRW_NEGATIVE_BALANCE      the DMA's latest balance has billed consumption above its net input            key nrw:negative:<dma>
 *   NRW_LOW_COVERAGE          the DMA's latest balance is below the minimum coverage                          key nrw:low_coverage:<dma>
 *   NRW_NEGATIVE_REAL_LOSS    the DMA's latest balance has apparent-loss assumptions above its NRW volume (real loss would be < 0)   key nrw:negative_real:<dma>
 *   NRW_NO_BULK_METER         a DMA with accounts has no bulk meter installed (informational: no balance is possible)   key nrw:no_bulk:<dma>
 * The owner is the member chosen in `nrw.schedule` (none: they wait in the team queue until someone takes them). There is no severity column on exceptions; the
 * no-bulk-meter one is informational by its wording and its place at the bottom of the age order (it is raised last and never repeats).
 */

const PREFIX = "nrw:";
export const bulkMissingKey = (meterId: string) => `${PREFIX}bulk_missing:${meterId}`;
export const negativeKey = (dmaId: string) => `${PREFIX}negative:${dmaId}`;
export const lowCoverageKey = (dmaId: string) => `${PREFIX}low_coverage:${dmaId}`;
export const negativeRealKey = (dmaId: string) => `${PREFIX}negative_real:${dmaId}`;
export const noBulkKey = (dmaId: string) => `${PREFIX}no_bulk:${dmaId}`;

interface Want {
  key: string;
  type: ExceptionType;
  title: string;
  detail: string;
  subject: { kind: "meter" | "dma"; ref: string };
  areaId: string;
}

export interface NrwExceptionResult {
  raised: number;
  resolved: number;
}

/** Re-evaluates every NRW exception of the organization. Safe to run again: an open one is left alone, a cleared one is resolved. */
export async function syncNrwExceptions(env: ActionEnv, today: string): Promise<NrwExceptionResult> {
  const { tx, organizationId } = env;
  const wants = new Map<string, Want>();
  const ownerUserId = (await readSetting(tx, nrwScheduleSetting)).value.ownerUserId;

  // Latest balance per DMA (by window, then by when it was computed): a manual run of an older window does not decide.
  const latest = await tx
    .selectDistinctOn([balanceRun.dmaId], { dmaId: balanceRun.dmaId, status: balanceRun.status, windowFrom: balanceRun.windowFrom, windowTo: balanceRun.windowTo, nrwPercent: balanceRun.nrwPercent, coverageShare: balanceRun.coverageShare, nrwVolume: balanceRun.nrwVolume, flags: balanceRun.flags })
    .from(balanceRun)
    .orderBy(asc(balanceRun.dmaId), desc(balanceRun.windowTo), desc(balanceRun.computedAt));

  const bulk = await dmasWithBulkMeters(tx);
  const withInlet = new Set(bulk.filter((b) => b.inlets > 0).map((b) => b.dmaId));
  const membership = await dmaMembership(tx);
  const dmasWithAccounts = [...new Set(membership.map((m) => m.dmaId))];
  const overdue = (await bulkSchedule(tx, today)).filter((b) => b.dueDate < today);

  const names = await areasById(tx, [...new Set([...latest.map((l) => l.dmaId), ...dmasWithAccounts, ...overdue.map((o) => o.dmaId)])]);
  const nameOf = (dmaId: string) => names.get(dmaId)?.name ?? "DMA";

  for (const l of latest) {
    const window = `${l.windowFrom} to ${l.windowTo}`;
    if (l.status === "negative") {
      wants.set(negativeKey(l.dmaId), {
        key: negativeKey(l.dmaId),
        type: "NRW_NEGATIVE_BALANCE",
        title: `Negative water balance: ${nameOf(l.dmaId)}`,
        detail: `Billed and assumed consumption exceed the water measured into ${nameOf(l.dmaId)} by ${l.nrwVolume?.replace("-", "")} units (${window}). Check the bulk meters (under-reading, a missing outlet) and the bills (estimates, a wrongly attributed account).`,
        subject: { kind: "dma", ref: nameOf(l.dmaId) },
        areaId: l.dmaId,
      });
    }
    if (Array.isArray(l.flags) && l.flags.includes("negative_real_loss")) {
      wants.set(negativeRealKey(l.dmaId), {
        key: negativeRealKey(l.dmaId),
        type: "NRW_NEGATIVE_REAL_LOSS",
        title: `Loss assumptions exceed NRW: ${nameOf(l.dmaId)}`,
        detail: `The apparent losses taken from cases and assumed percentages in ${nameOf(l.dmaId)} (${window}) are larger than its whole non-revenue water (${l.nrwVolume} units), which would leave real losses below zero. Review the loss assumptions in the NRW settings and the cases' assessed units.`,
        subject: { kind: "dma", ref: nameOf(l.dmaId) },
        areaId: l.dmaId,
      });
    }
    if (l.status === "low_coverage") {
      wants.set(lowCoverageKey(l.dmaId), {
        key: lowCoverageKey(l.dmaId),
        type: "NRW_LOW_COVERAGE",
        title: `Low billing coverage: ${nameOf(l.dmaId)}`,
        detail: `Only ${Math.round(Number(l.coverageShare ?? 0) * 100)} percent of the accounts in ${nameOf(l.dmaId)} have an actual bill covering ${window} or an assumed consumption figure, so its non-revenue water figure is unreliable. Read and bill the missing accounts, or set an assumed consumption for their category.`,
        subject: { kind: "dma", ref: nameOf(l.dmaId) },
        areaId: l.dmaId,
      });
    }
  }
  for (const dmaId of dmasWithAccounts) {
    if (withInlet.has(dmaId)) continue;
    wants.set(noBulkKey(dmaId), {
      key: noBulkKey(dmaId),
      type: "NRW_NO_BULK_METER",
      title: `No bulk meter: ${nameOf(dmaId)}`,
      detail: `${nameOf(dmaId)} has customer accounts but no installed bulk (inlet) meter, so its water balance cannot be computed. Register and install one (informational).`,
      subject: { kind: "dma", ref: nameOf(dmaId) },
      areaId: dmaId,
    });
  }
  const timeZone = await organizationTimeZone(tx);
  for (const o of overdue) {
    wants.set(bulkMissingKey(o.meterId), {
      key: bulkMissingKey(o.meterId),
      type: "NRW_BULK_READING_MISSING",
      title: `Bulk reading overdue: ${o.serial}`,
      detail: `The ${o.kind} meter ${o.serial} in ${nameOf(o.dmaId)} was due for reading on ${o.dueDate}${o.lastReadAt ? ` (last read ${todayIn(timeZone, o.lastReadAt)})` : " and has never been read"}. Until it is read the water balance of the DMA is incomplete.`,
      subject: { kind: "meter", ref: o.serial },
      areaId: o.dmaId,
    });
  }

  const open = await openDedupeKeys(tx, PREFIX);
  let raised = 0;
  let resolved = 0;
  for (const w of wants.values()) {
    if (!names.has(w.areaId)) {
      wants.delete(w.key); // not a kernel area any more: nothing to place the exception on
      continue;
    }
    if (open.has(w.key)) continue; // raising again would only count another occurrence every pass
    await raiseException(tx, organizationId, { type: w.type, source: "nrw", title: w.title, detail: w.detail, subject: w.subject, areaId: w.areaId, ownerUserId, dedupeKey: w.key });
    raised += 1;
  }
  for (const key of open) {
    if (!wants.has(key)) {
      await resolveByDedupeKey(tx, key, "The condition no longer holds");
      resolved += 1;
    }
  }
  return { raised, resolved };
}
