import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { currentHref, navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

describe("navigation for the final bill review (B-12)", () => {
  it("shows the screen with Collections and collections:read only", () => {
    expect(hrefs(["collections"], ["collections:read"])).toContain("/collections/final-bills");
    expect(hrefs(["billing"], ["collections:read"])).not.toContain("/collections/final-bills");
    expect(hrefs(["collections"], ["billing:read"])).not.toContain("/collections/final-bills");
  });

  it("marks it as current under its own path", () => {
    const items = navFor(["collections"], ["collections:read"]);
    expect(currentHref("/collections/final-bills", items)).toBe("/collections/final-bills");
  });
});
