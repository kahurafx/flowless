import { notFound } from "next/navigation";
import { connection } from "next/server";
import { accountLabels } from "./account-labels";
import { getHierarchy } from "./hierarchy";
import { getApi, requireModule } from "./session";
import { walkingOrder } from "@/lib/portal-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 200;
const MAX_PAGES = 100;
/** Customer names cost one read each (there is no batch read), so a very long route shows addresses only. */
export const LABEL_LIMIT = 400;

/**
 * U-02: the service points directly on a route in walking order (sequenced first, then the rest). The list endpoint also returns
 * points on routes below the chosen one and saving accepts only the route itself, so the list is cut to the exact route. Every
 * page is read before the editor shows, because a point left out of a save becomes unsequenced.
 */
export async function getWalkingOrder(routeId: string) {
  await connection();
  const session = await requireModule("accounts", "accounts:read");
  if (!UUID.test(routeId)) notFound();
  const { routes } = await getHierarchy();
  const route = routes.find((r) => r.id === routeId);
  if (!route) notFound();
  const { api } = await getApi();
  const points: Awaited<ReturnType<typeof api.accounts.servicePoints.list>> = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await api.accounts.servicePoints.list({ routeId, limit: PAGE, ...(after ? { after } : {}) });
    points.push(...batch.filter((p) => p.routeId === routeId));
    if (batch.length < PAGE) break;
    after = batch.at(-1)?.id;
  }
  const ordered = walkingOrder(points);
  const labels = ordered.length <= LABEL_LIMIT ? await accountLabels(ordered.flatMap((p) => (p.accountId ? [p.accountId] : []))) : new Map();
  return {
    route: { id: route.id, code: route.code, name: route.name, archived: Boolean(route.archivedAt) },
    points: ordered.map((p) => {
      const l = p.accountId ? labels.get(p.accountId) : undefined;
      return { id: p.id, address: p.address as string, routeSequence: p.routeSequence, accountNumber: l?.number ?? null, customerName: l?.customerName ?? null, connectionStatus: p.connectionStatus as string };
    }),
    namesSkipped: ordered.length > LABEL_LIMIT,
    canEdit: session.access.permissions.some((p) => p === "accounts:update"),
  };
}
export type WalkingOrderPage = Awaited<ReturnType<typeof getWalkingOrder>>;
