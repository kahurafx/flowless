import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { currentHref, navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

const GROUP = ["/inventory", "/inventory/stores", "/inventory/stock", "/inventory/movements", "/inventory/serials", "/inventory/valuation", "/inventory/charges"];

describe("navigation for Inventory (Phase 10 N8a)", () => {
  it("shows the group only with the module and inventory:read", () => {
    expect(hrefs(["inventory"], ["inventory:read"])).toEqual(expect.arrayContaining(GROUP));
    for (const href of GROUP) {
      expect(hrefs(["work-orders"], ["inventory:read"])).not.toContain(href);
      expect(hrefs(["inventory"], ["accounts:read"])).not.toContain(href);
      expect(hrefs(["inventory"], ["inventory:issue"])).not.toContain(href);
    }
  });

  it("works whatever else is licensed: Inventory alone is enough", () => {
    expect(hrefs(["inventory"], ["inventory:read"])).toEqual(expect.arrayContaining(GROUP));
    expect(hrefs(["inventory", "billing", "accounts", "work-orders"], ["inventory:read"])).toEqual(expect.arrayContaining(GROUP));
  });

  it("gates Inventory settings by the module and settings:manage", () => {
    expect(hrefs(["inventory"], ["settings:manage"])).toContain("/settings/inventory");
    expect(hrefs(["inventory"], ["inventory:manage"])).not.toContain("/settings/inventory");
    expect(hrefs(["billing"], ["settings:manage"])).not.toContain("/settings/inventory");
  });

  it("marks the most specific Inventory item as current", () => {
    const items = navFor(["inventory"], ["inventory:read"]);
    expect(currentHref("/inventory/items/abc", items)).toBe("/inventory");
    expect(currentHref("/inventory/items/new", items)).toBe("/inventory");
    expect(currentHref("/inventory/serials/M-100", items)).toBe("/inventory/serials");
    expect(currentHref("/inventory/movements", items)).toBe("/inventory/movements");
  });
});
