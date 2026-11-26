import type { Permission } from "@flowless/shared-types";
import { userId, type BwpContext } from "./context";

/*
 * What BWP's users have beyond their role (K-03). The users themselves are `BWP_ORGANIZATION` in
 * `@flowless/auth/dev-seed`; the table of who is who is in packages/seed/CLAUDE.md.
 */

/** Extra permissions, by username. */
export const BWP_GRANTS: Record<string, readonly Permission[]> = {
  // Storekeeper: the least-privileged role plus Inventory.
  gitonga: ["inventory:read", "inventory:issue", "inventory:manage"],
  // Migration lead: manager already reads and runs migrations. Needs an unrestricted scope.
  wangeci: ["migration:read", "migration:run", "migration:rollback", "migration:accept_variance"],
};

/**
 * Users limited to one zone, by username: an area code, or null for the first zone by code. Everyone else
 * stays unrestricted, so a tester can limit one of them (U-022).
 */
export const BWP_ZONE_SCOPES: Record<string, string | null> = { wambui: "Z-01", njoki: "Z-02" };

export async function grantBwpPermissions(ctx: BwpContext): Promise<void> {
  for (const [username, permissions] of Object.entries(BWP_GRANTS)) {
    // Granting what is already granted does nothing.
    for (const permission of permissions) await ctx.api.access.grant({ userId: userId(ctx, username), permission });
  }
}

/**
 * Applies the zone limits once zones exist. A member who already has a scope keeps it, so a re-run neither
 * changes anything nor undoes a tester's choice of zone. Returns username -> zone code, for those limited by this run.
 */
export async function scopeBwpStaff(ctx: BwpContext): Promise<{ applied: Record<string, string>; pending: string[] }> {
  const zones = (await ctx.api.hierarchy.areas({ includeArchived: false }))
    .filter((a) => a.level === "zone")
    .sort((a, b) => a.code.localeCompare(b.code));
  const scoped = new Set((await ctx.api.access.scopes()).map((s) => s.userId));
  const applied: Record<string, string> = {};
  const pending: string[] = [];
  for (const [username, code] of Object.entries(BWP_ZONE_SCOPES)) {
    const member = userId(ctx, username);
    if (scoped.has(member)) continue;
    const zone = code ? zones.find((z) => z.code === code) : zones[0];
    if (!zone) {
      pending.push(username);
      continue;
    }
    await ctx.api.access.setScope({ userId: member, areaIds: [zone.id], routeIds: [] });
    applied[username] = zone.code;
  }
  return { applied, pending };
}
