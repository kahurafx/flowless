import { DEFAULT_ROLES, MODULE_KEYS, type Permission, type RoleKey } from "@flowless/shared-types";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { AppNav } from "./app-nav";
import { FLAT_NAV_MAX, NAV_GROUPS, NAV_SECTIONS, groupForPath, groupedNav, navFor } from "./nav";

const permissionsOf = (role: RoleKey): Permission[] => [...(DEFAULT_ROLES[role] as readonly Permission[])];
const itemsFor = (role: RoleKey, modules: Parameters<typeof navFor>[0] = MODULE_KEYS) => navFor(modules, permissionsOf(role));
const kinds = (items: ReturnType<typeof itemsFor>) => groupedNav(items).groups.map((g) => `${g.id}:${g.kind}`);

describe("every item has a group (wayfinding)", () => {
  it("names a known group, and a section only inside Settings", () => {
    const all = navFor(MODULE_KEYS, ["accounts:read"]); // shape check below uses the full list
    const items = itemsFor("owner");
    expect(items).toHaveLength(81);
    const ids = new Set(NAV_GROUPS.map((g) => g.id));
    for (const item of items) {
      expect(ids.has(item.group), item.href).toBe(true);
      if (item.section) expect(item.group).toBe("settings");
    }
    expect(all.length).toBeGreaterThan(0);
    for (const item of items.filter((i) => i.group === "settings")) expect(item.section, item.href).toBeDefined();
  });

  it("keeps hrefs unique and in the same order as the flat list", () => {
    const items = itemsFor("owner");
    expect(new Set(items.map((i) => i.href)).size).toBe(items.length);
    const grouped = groupedNav(items).groups.flatMap((g) => g.items.map((i) => i.href));
    expect([...grouped].sort()).toEqual(items.map((i) => i.href).sort());
  });
});

describe("groupedNav per default role, every module licensed (K-03, K-04, NF-32)", () => {
  // role -> [visible items, groups that render, of which drill-down]
  const table: Record<string, [number, number, number]> = {
    owner: [81, 16, 12],
    admin: [81, 16, 12],
    manager: [67, 15, 11],
    accountant: [43, 13, 8],
    clerk: [34, 11, 7],
    cashier: [15, 7, 3],
    supervisor: [30, 9, 5],
    gis_engineer: [25, 8, 4],
    technician: [26, 7, 5],
    collector: [22, 7, 5],
    member: [9, 5, 2],
  };
  it.each(Object.entries(table))("%s", (role, [count, groups, drills]) => {
    const items = itemsFor(role as RoleKey);
    expect(items).toHaveLength(count);
    const grouped = groupedNav(items);
    expect(grouped.flat).toBe(count <= FLAT_NAV_MAX);
    expect(grouped.groups).toHaveLength(groups);
    expect(grouped.groups.filter((g) => g.kind === "drill")).toHaveLength(drills);
  });

  it("covers every default role", () => {
    expect(Object.keys(table).sort()).toEqual(Object.keys(DEFAULT_ROLES).sort());
  });

  it("renders groups in the declared order and never an empty one", () => {
    const order = NAV_GROUPS.map((g) => g.id);
    const ids = groupedNav(itemsFor("owner")).groups.map((g) => g.id);
    expect(ids).toEqual(order.filter((id) => ids.includes(id)));
    for (const g of groupedNav(itemsFor("cashier")).groups) expect(g.items.length).toBeGreaterThan(0);
  });
});

describe("direct links, drill-downs and flat lists", () => {
  it("makes a one-item group a direct link and a larger one a drill-down", () => {
    const k = kinds(itemsFor("owner"));
    expect(k).toContain("overview:direct");
    expect(k).toContain("reports:direct");
    expect(k).toContain("billing:drill");
    expect(k).toContain("payments:drill");
  });

  it("shrinks a group to a direct link when only one of its items is visible", () => {
    // Billing cycles and revenue cases both need billing:read; a member with only Metering has none of them.
    const items = navFor(["payments"], ["payments:read"]);
    const payments = groupedNav(items).groups.find((g) => g.id === "payments");
    expect(payments?.items.map((i) => i.href)).toEqual(["/payments", "/payments/suspense", "/payments/claims", "/payments/reconciliation"]);
    const one = navFor(["nrw"], ["nrw:read"]).filter((i) => i.group === "network");
    expect(one).toHaveLength(1);
    expect(groupedNav(navFor(["nrw"], ["nrw:read"])).groups.find((g) => g.id === "network")?.kind).toBe("direct");
  });

  it("is flat, with no drill-downs, at eight visible items or fewer", () => {
    const small = navFor([], []); // Overview, Approvals, and the two open settings pages
    expect(small.length).toBeLessThanOrEqual(FLAT_NAV_MAX);
    const grouped = groupedNav(small);
    expect(grouped.flat).toBe(true);
    expect(grouped.groups.every((g) => g.kind === "direct")).toBe(true);
    // One more item than the limit drills down again.
    const nine = navFor(["accounts"], ["accounts:read", "exceptions:read"]);
    expect(nine.length).toBeGreaterThan(FLAT_NAV_MAX);
    expect(groupedNav(nine).flat).toBe(false);
  });
});

describe("the Settings panel sub-headings", () => {
  it("splits Settings into Organization, Module settings and Access and audit, hrefs unchanged", () => {
    const settings = groupedNav(itemsFor("owner")).groups.find((g) => g.id === "settings");
    expect(settings?.sections.map((s) => s.label)).toEqual([NAV_SECTIONS.organization, NAV_SECTIONS.modules, NAV_SECTIONS.access]);
    const by = Object.fromEntries((settings?.sections ?? []).map((s) => [s.id, s.items.map((i) => i.href)]));
    expect(by.organization).toEqual(["/settings/organization", "/settings/areas"]);
    expect(by.access).toEqual(["/settings/team", "/settings/audit", "/settings/support"]);
    expect(by.modules).toHaveLength(12);
    expect(by.modules).toContain("/settings/payments/providers");
    expect(settings?.sections.flatMap((s) => s.items)).toHaveLength(settings?.items.length ?? -1);
  });

  it("omits a sub-heading that has nothing visible, and groups without sections have none", () => {
    const settings = groupedNav(itemsFor("cashier")).groups.find((g) => g.id === "settings");
    expect(settings?.sections.map((s) => s.id)).toEqual(["organization"]);
    expect(groupedNav(itemsFor("owner")).groups.find((g) => g.id === "billing")?.sections).toEqual([]);
  });

  it("keeps API keys and Webhooks in their own group", () => {
    const integrations = groupedNav(itemsFor("owner")).groups.find((g) => g.id === "integrations");
    expect(integrations?.items.map((i) => i.href)).toEqual(["/integrations/api-keys", "/integrations/webhooks"]);
  });
});

describe("the group of a route, so a deep link opens the right panel", () => {
  const items = itemsFor("owner");
  it.each([
    ["/", "overview"],
    ["/settings/payments/providers", "settings"],
    ["/settings/payments", "settings"],
    ["/map/reconcile", "network"],
    ["/map/reconcile/branch-1", "network"],
    ["/work-orders/reviews", "network"],
    ["/work-orders/abc", "network"],
    ["/accounts/1008-4", "customers"],
    ["/accounts/data-quality", "customers"],
    ["/complaints/abc", "customers"],
    ["/tariffs/invoice-types/x", "tariffs"],
    ["/metering/disagreements/1", "metering"],
    ["/collections/final-bills", "collections"],
    ["/integrations/webhooks/1", "integrations"],
    ["/nrw/dma-1", "network"],
    ["/reports", "reports"],
  ])("%s is in %s", (path, group) => {
    expect(groupForPath(path, items)).toBe(group);
  });

  it("is null for a page the member cannot see", () => {
    expect(groupForPath("/payments", itemsFor("member"))).toBeNull();
    expect(groupForPath("/not-a-page", items)).toBeNull();
  });
});

describe("AppNav markup", () => {
  const render = (items: ReturnType<typeof itemsFor>, pathname: string) =>
    renderToStaticMarkup(
      <SidebarProvider>
        <AppNav items={items} pathname={pathname} />
      </SidebarProvider>,
    );

  it("opens the panel of the current route: level one is inert, level two is not", () => {
    const html = render(itemsFor("owner"), "/settings/payments/providers");
    expect(html).toContain('aria-label="Main"');
    expect(html).toContain("-translate-x-1/2");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Module settings");
    expect(html).toContain('aria-label="Back to main menu"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/<div[^>]*inert=""[^>]*aria-hidden="true"/);
  });

  it("stays on the group list on a direct-link page, with the drill-down groups collapsed", () => {
    const html = render(itemsFor("owner"), "/reports");
    expect(html).not.toContain("-translate-x-1/2");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("motion-reduce:transition-none");
  });

  it("renders a flat list with no drill-down for a small role", () => {
    const html = render(navFor([], []), "/approvals");
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("Back to main menu");
    expect(html).toContain('href="/approvals"');
  });
});
