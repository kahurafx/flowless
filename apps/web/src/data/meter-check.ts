import { METER_CHECK_SOURCE, meterCheckText } from "@/lib/meter-check";
import { orNull } from "./accounts";
import { getApi, getSession } from "./session";

/**
 * What the new-job form starts with for a zero-consumption meter check (M-10, W-01):
 * `/work-orders/new?kind=inspection_general&meter=<id>&exception=<id>`. Each part is read through its own module's
 * procedures and left blank without the licence, permission or scope. The job's asset is the meter's service point.
 */
export async function getMeterCheckPrefill(meterId: string, exceptionId: string) {
  const { organization, access } = await getSession();
  const { api } = await getApi();
  const metering = organization.entitlements.includes("metering") && access.permissions.includes("meters:read");
  const accounts = organization.entitlements.includes("accounts") && access.permissions.includes("accounts:read");
  const found = metering ? await orNull(api.metering.meters.get({ meterId })) : null;
  const servicePointId = found?.installation?.servicePointId;
  const point = accounts && servicePointId ? await orNull(api.accounts.servicePoints.get({ id: servicePointId })) : null;
  const account = point ? await orNull(api.accounts.get({ id: point.accountId })) : null;
  // Only an area the member's scope allows: creating the job refuses any other.
  const { scope } = access;
  const areaId = [point?.dmaId, point?.zoneId, point?.schemeId].find((id) => id && (scope.kind === "all" || scope.areaIds.includes(id)));
  return {
    ...meterCheckText({ exceptionId, serial: found?.meter.serial ?? null, accountNumber: account?.number ?? null, address: point?.address ?? null }),
    source: METER_CHECK_SOURCE,
    asset: point ? { id: point.id, label: `Service point: ${point.address}`, at: point.location } : null,
    areaId: areaId ?? "",
    lat: point?.location ? String(point.location.lat) : "",
    lng: point?.location ? String(point.location.lng) : "",
    locationNote: point?.address ?? "",
  };
}
