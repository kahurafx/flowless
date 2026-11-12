import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { currentHref, navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

const screens = ["/collections/tasks", "/collections/commitments", "/collections/disconnection", "/collections/requests"];

describe("navigation for Collections (D-01 to D-03, K-04)", () => {
  it("shows the screens only with the module and collections:read", () => {
    expect(hrefs(["collections"], ["collections:read"])).toEqual(expect.arrayContaining(screens));
    for (const href of screens) {
      expect(hrefs(["accounts"], ["collections:read"])).not.toContain(href);
      expect(hrefs(["collections"], ["accounts:read"])).not.toContain(href);
    }
  });

  it("gates the settings by settings:manage and the module", () => {
    expect(hrefs(["collections"], ["collections:read"])).not.toContain("/settings/collections");
    expect(hrefs(["collections"], ["settings:manage"])).toContain("/settings/collections");
    expect(hrefs(["billing"], ["settings:manage"])).not.toContain("/settings/collections");
  });

  it("marks the most specific screen as current", () => {
    const items = navFor(["collections"], ["collections:read", "settings:manage"]);
    expect(currentHref("/collections/tasks/runs", items)).toBe("/collections/tasks");
    expect(currentHref("/collections/commitments/abc", items)).toBe("/collections/commitments");
    expect(currentHref("/settings/collections", items)).toBe("/settings/collections");
  });
});
