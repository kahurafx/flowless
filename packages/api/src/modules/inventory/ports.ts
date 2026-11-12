import { registerGateSource, servicePointsOf, type GateSource } from "../accounts";
import { installedAtServicePoints } from "./installed";

/*
 * What Inventory tells Accounts (C-05, C-06, NF-31): the `meter_installed` activation gate. Registered with
 * `requires: ["work-orders", "inventory"]`, so an organization without either never asks and the office
 * checklist decides, as before.
 */

/**
 * Met when the custody trail says a meter is installed at one of the account's service points (installed and
 * confirmed in inventory). When the trail says nothing, the source gives no answer (null) rather than "unmet":
 * a meter installed before Inventory was in use, or by the office through Metering alone, must still be
 * confirmable on the checklist, and a source's "unmet" would not yield to a tick.
 */
export const meterInstalledSource: GateSource = async (tx, _organizationId, accountId) => {
  const points = await servicePointsOf(tx, accountId);
  const installed = await installedAtServicePoints(tx, points.map((p) => p.servicePointId));
  const first = installed[0];
  return first ? { met: true, detail: `Meter ${first.serial} installed and confirmed in inventory` } : null;
};

export function registerPorts(): void {
  registerGateSource("meter_installed", meterInstalledSource, { requires: ["work-orders", "inventory"] });
}
