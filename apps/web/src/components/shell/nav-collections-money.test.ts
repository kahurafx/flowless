import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { currentHref, navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

describe("navigation for Disputes, write-offs and ageing (Phase 10 N8c)", () => {
  const screens = ["/collections/disputes", "/collections/write-offs", "/collections/ageing"];

  it("shows the three screens with Collections and collections:read", () => {
    for (const href of screens) {
      expect(hrefs(["collections"], ["collections:read"])).toContain(href);
      expect(hrefs(["accounts", "billing"], ["collections:read"])).not.toContain(href);
      expect(hrefs(["collections"], ["accounts:read"])).not.toContain(href);
    }
  });

  it("gates the settings page by the module and settings:manage", () => {
    expect(hrefs(["collections"], ["settings:manage"])).toContain("/settings/collections/disputes");
    expect(hrefs(["collections"], ["collections:manage"])).not.toContain("/settings/collections/disputes");
    expect(hrefs(["billing"], ["settings:manage"])).not.toContain("/settings/collections/disputes");
  });

  it("marks the case page as Disputes", () => {
    const items = navFor(["collections"], ["collections:read", "settings:manage"]);
    expect(currentHref("/collections/disputes/abc", items)).toBe("/collections/disputes");
    expect(currentHref("/settings/collections/disputes", items)).toBe("/settings/collections/disputes");
  });
});
