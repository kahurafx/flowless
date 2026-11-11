import type { Transaction } from "@flowless/db";
import type { UserActionEnv } from "../../kernel/action-env";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineConsumer } from "../../kernel/events";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { chargesApplyingTo, servicePointOf } from "../accounts";
import { metersWithoutBaseline, readingRecorded } from "../metering";

/*
 * The NO_BASELINE hold (Q-08, Phase 8 M5). An active metered account whose meter has no trusted last reading cannot be
 * billed for consumption: nobody knows where the meter stood at the cutover. The hold is a visible `NO_BASELINE`
 * exception with an owner and an age (NF-24), one per account. Billing already refuses to guess: with no trusted actual
 * reading its run holds the account (NO_BASELINE) instead of estimating, and the first verified reading only sets the
 * baseline and is not billed (`bill-account.ts`, engine S-8). Here we only make the hold visible at the cutover and close
 * it again by itself when a verified reading arrives.
 */

export const NO_BASELINE_PREFIX = "migration.no_baseline:";
export const noBaselineKey = (accountId: string) => `${NO_BASELINE_PREFIX}${accountId}`;

export interface BaselineScan {
  metering: boolean;
  /** Accounts held now, with the meter that has no baseline. */
  held: { accountId: string; meterId: string; servicePointId: string; newlyRaised: boolean }[];
  /** Holds closed because a baseline exists (or the account is no longer billed for consumption). */
  resolved: number;
}

/**
 * Finds installed customer meters with no trusted reading (Metering's published read), keeps the ones on accounts that
 * are billed for consumption (Accounts' status table), raises a NO_BASELINE exception for each (owned by whoever ran
 * the scan) and resolves holds that no longer apply. Safe to run again: an account already held is not raised twice.
 */
export async function scanNoBaseline(env: UserActionEnv): Promise<BaselineScan> {
  const { tx } = env;
  if (!(await loadEntitlements(tx)).includes("metering")) return { metering: false, held: [], resolved: 0 };
  const open = await openDedupeKeys(tx, NO_BASELINE_PREFIX);
  const held: BaselineScan["held"] = [];
  const keep = new Set<string>();
  for (const m of await metersWithoutBaseline(tx)) {
    if (!m.accountId) continue;
    const facts = await chargesApplyingTo(tx, m.accountId);
    if (!facts?.billsConsumption) continue;
    const key = noBaselineKey(m.accountId);
    keep.add(key);
    const newlyRaised = !open.has(key);
    if (newlyRaised) {
      const sp = await servicePointOf(tx, m.servicePointId);
      await raiseException(tx, env.organizationId, {
        type: "NO_BASELINE",
        source: "migration",
        title: `No baseline reading for account ${facts.number}`,
        detail: "The meter has no trusted last reading from the import. The account is not billed for consumption until a verified reading is taken; that reading becomes the baseline and is not billed.",
        subject: { kind: "account", ref: m.accountId },
        areaId: sp?.areaId ?? null,
        routeId: sp?.routeId ?? null,
        ownerUserId: env.actor.userId,
        dedupeKey: key,
      });
      await env.audit({ action: "migration.no_baseline_hold", subjectType: "account", subjectId: m.accountId, after: { meterId: m.meterId } });
    }
    held.push({ accountId: m.accountId, meterId: m.meterId, servicePointId: m.servicePointId, newlyRaised });
  }
  let resolved = 0;
  for (const key of open) {
    if (keep.has(key)) continue;
    await resolveByDedupeKey(tx, key, "A trusted reading exists, so the account has a baseline");
    resolved += 1;
  }
  return { metering: true, held, resolved };
}

/** Resolves an account's hold; used by the consumer below. */
export const releaseNoBaseline = (tx: Transaction, accountId: string) => resolveByDedupeKey(tx, noBaselineKey(accountId), "A verified reading was recorded; it is the baseline");

/**
 * The first verified reading ends the hold (Q-08). Any cleared actual reading counts, imported ones too (a replayed
 * import event resolves it as well: resolving is not a notification). The reading itself is not billed: Billing takes
 * it as the baseline.
 */
export const releaseOnVerifiedReading = defineConsumer({
  name: "migration.release_no_baseline",
  module: "migration",
  event: readingRecorded,
  async handle(ctx, e) {
    if (!e.accountId || !e.cleared || e.source === "estimate") return;
    await releaseNoBaseline(ctx.tx, e.accountId);
  },
});
