import { withTenant, type Database, type Transaction } from "@flowless/db";
import { sql } from "drizzle-orm";
import { systemEnv, type ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { serviceStateFacts, type ServiceStateFact } from "../accounts";
import { installedMeters } from "../metering";
import { consistencySetting } from "./consistency-settings";
import { everInstalledAt, installedAtServicePoints, statusOfSerials } from "./installed";

/*
 * The nightly consistency check (I-03, NF-24). For every service point in use it compares three views of the
 * same meter: the account's service status (Accounts' published read), Inventory's custody trail (which unit is
 * installed there) and, while Metering is licensed, Metering's installed meter (its published read, joined by
 * serial). Each disagreement is one METER_CONSISTENCY exception per service point and kind (dedupe
 * `meter_consistency:<kind>:<service point>`, owner from the setting), raised once and resolved by itself the
 * night the data agrees again, the setting is turned off, or the service point leaves the check.
 *
 *  - connected_no_meter: an active, connected account with no meter installed (see `connectedWithoutMeter`).
 *  - disconnected_meter_installed: a disconnected account whose meter is still installed, when the organization
 *    expects disconnection to remove it (`disconnectionRemovesMeter`).
 *  - custody_mismatch: Metering has meter X installed and Inventory says X is somewhere else (in store, issued,
 *    removed), or Inventory has a unit installed where Metering has none, or the two name different serials.
 *    A serial Inventory does not hold at all is not a mismatch (it is simply not tracked).
 */

const PREFIX = "meter_consistency:";
const PAGE = 500;
export const consistencyKey = (kind: string, servicePointId: string) => `${PREFIX}${kind}:${servicePointId}`;

export interface ConsistencyResult {
  raised: number;
  resolved: number;
}

interface Finding {
  kind: "connected_no_meter" | "disconnected_meter_installed" | "custody_mismatch";
  title: string;
  detail: string;
}

/** The pure rules for one service point. */
export function findings(
  fact: Pick<ServiceStateFact, "commercialStatus" | "serviceStatus" | "accountNumber">,
  views: {
    inventorySerial: string | null;
    meteringSerial: string | null;
    meteringLicensed: boolean;
    /** Inventory's status for the serial Metering names, when it holds that unit. */
    meteringSerialInInventory: { status: string } | null;
    everHadMeter: boolean;
  },
  config: { disconnectionRemovesMeter: boolean; connectedWithoutMeter: "off" | "after_removal" | "always" },
): Finding[] {
  const out: Finding[] = [];
  const meter = views.inventorySerial ?? views.meteringSerial;
  const who = `account ${fact.accountNumber}`;
  if (fact.serviceStatus === "CONNECTED" && fact.commercialStatus === "ACTIVE" && !meter && config.connectedWithoutMeter !== "off" && (config.connectedWithoutMeter === "always" || views.everHadMeter)) {
    out.push({ kind: "connected_no_meter", title: `Connected without a meter: ${fact.accountNumber}`, detail: `The service of ${who} is connected and the account is active, but no meter is installed${views.everHadMeter ? " (a meter was taken off and none put on)" : ""}.` });
  }
  // A new or unpaid account is disconnected by default and is about to be connected: only a disconnection of a live account counts.
  const awaitingConnection = fact.commercialStatus === "NEW" || fact.commercialStatus === "PENDING_PAYMENT";
  if (config.disconnectionRemovesMeter && fact.serviceStatus === "DISCONNECTED" && !awaitingConnection && meter) {
    out.push({ kind: "disconnected_meter_installed", title: `Disconnected with the meter still installed: ${fact.accountNumber}`, detail: `The service of ${who} is disconnected and meter ${meter} is still installed. Take it off, or reconnect.` });
  }
  if (views.meteringLicensed) {
    if (views.meteringSerial && views.inventorySerial && views.meteringSerial !== views.inventorySerial) {
      out.push({ kind: "custody_mismatch", title: `Meter records disagree: ${fact.accountNumber}`, detail: `Metering has ${views.meteringSerial} installed for ${who}; the inventory trail has ${views.inventorySerial}.` });
    } else if (views.meteringSerial && !views.inventorySerial && views.meteringSerialInInventory) {
      out.push({ kind: "custody_mismatch", title: `Installed meter shown ${views.meteringSerialInInventory.status.replace("_", " ")} in inventory: ${fact.accountNumber}`, detail: `Metering has ${views.meteringSerial} installed for ${who}, but inventory shows it as ${views.meteringSerialInInventory.status.replace("_", " ")}. Record the installation or correct the meter.` });
    } else if (views.inventorySerial && !views.meteringSerial) {
      out.push({ kind: "custody_mismatch", title: `Meter installed in inventory only: ${fact.accountNumber}`, detail: `Inventory has ${views.inventorySerial} installed for ${who}, but Metering has no meter installed there. Install it in the meter register.` });
    }
  }
  return out;
}

/** Runs the check for the env's organization. Safe to run again. */
export async function checkMeterConsistency(env: ActionEnv): Promise<ConsistencyResult> {
  const { tx, organizationId } = env;
  const config = (await readSetting(tx, consistencySetting)).value;
  const open = await openDedupeKeys(tx, PREFIX);
  const seen = new Set<string>();
  let raised = 0;
  const entitlements = await loadEntitlements(tx);
  const comparable = config.enabled && entitlements.includes("accounts");
  if (comparable) {
    const meteringLicensed = entitlements.includes("metering");
    let after: string | null = null;
    for (;;) {
      const facts: ServiceStateFact[] = await serviceStateFacts(tx, after, PAGE);
      const ids = facts.map((f) => f.servicePointId);
      const inventory = new Map((await installedAtServicePoints(tx, ids)).map((r) => [r.servicePointId, r.serial]));
      const ever = await everInstalledAt(tx, ids);
      const metering = new Map((meteringLicensed ? await installedMeters(tx, ids) : []).map((r) => [r.servicePointId, r.serial]));
      const held = await statusOfSerials(tx, [...metering.values()]);
      for (const fact of facts) {
        const meteringSerial = metering.get(fact.servicePointId) ?? null;
        const unit = meteringSerial ? (held.get(meteringSerial) ?? null) : null;
        // Metering's meter is installed in Inventory too only when the unit says installed at this very point.
        const unitHere = unit && unit.status === "installed" && unit.reference === fact.servicePointId;
        const inventorySerial = inventory.get(fact.servicePointId) ?? (unitHere ? meteringSerial : null);
        for (const f of findings(fact, { inventorySerial, meteringSerial, meteringLicensed, meteringSerialInInventory: unit && !unitHere ? { status: unit.status } : null, everHadMeter: ever.has(fact.servicePointId) || metering.has(fact.servicePointId) }, config)) {
          const key = consistencyKey(f.kind, fact.servicePointId);
          seen.add(key);
          if (open.has(key)) continue;
          await raiseException(tx, organizationId, {
            type: "METER_CONSISTENCY",
            source: "inventory",
            title: f.title,
            detail: f.detail,
            subject: { kind: "account", ref: fact.accountNumber },
            ...(fact.areaId ? { areaId: fact.areaId } : {}),
            ...(fact.routeId ? { routeId: fact.routeId } : {}),
            ...(config.ownerUserId ? { ownerUserId: config.ownerUserId } : {}),
            dedupeKey: key,
          });
          raised += 1;
        }
      }
      if (facts.length < PAGE) break;
      after = facts[facts.length - 1]!.servicePointId;
    }
  }
  let resolved = 0;
  for (const key of open) {
    if (seen.has(key)) continue;
    await resolveByDedupeKey(tx, key, comparable ? "Service status, inventory and the meter register agree again" : "The consistency check is off");
    resolved += 1;
  }
  return { raised, resolved };
}

/** The worker's nightly pass: every organization licensed for Inventory, each inside its own tenant. Returns how many exceptions it raised. */
export async function sweepMeterConsistency(db: Database, { batch = 50 }: { batch?: number } = {}): Promise<number> {
  let raised = 0;
  let after: string | null = null;
  for (;;) {
    const orgs: { organization_id: string }[] = await db.execute(sql`select * from inventory.consistency_organizations(${after}::uuid, ${batch})`);
    for (const { organization_id: organizationId } of orgs) {
      raised += await withTenant(db, organizationId, async (tx: Transaction) => (await checkMeterConsistency(systemEnv(tx, organizationId))).raised);
    }
    if (orgs.length < batch) return raised;
    after = orgs[orgs.length - 1]!.organization_id;
  }
}
