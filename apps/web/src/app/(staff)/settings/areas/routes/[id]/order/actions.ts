"use server";

import { runAction } from "@/data/run-action";

/** U-02: saves the walking order of a route. Every point on the route is listed; one left out goes back to unsequenced. Needs `accounts:update`. */
export async function saveWalkingOrderAction(routeId: string, servicePointIds: string[]) {
  if (servicePointIds.length === 0) return { error: "Nothing to save: this route has no service points" } as const;
  if (new Set(servicePointIds).size !== servicePointIds.length) return { error: "A service point is listed twice. Reload the page." } as const;
  return runAction((api) => api.accounts.servicePoints.setRouteOrder({ routeId, servicePointIds }).then((r) => ({ sequenced: r.sequenced, changed: r.changed })));
}
