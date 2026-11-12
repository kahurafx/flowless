import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { currentHref, navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

describe("navigation for the Customer portal and reading disagreements (Phase 9 P5b)", () => {
  it("shows the portal screens only with the module and portal:manage", () => {
    for (const href of ["/portal-admin", "/complaints"]) {
      expect(hrefs(["portal"], ["portal:manage"])).toContain(href);
      expect(hrefs(["accounts"], ["portal:manage"])).not.toContain(href);
      expect(hrefs(["portal"], ["accounts:read"])).not.toContain(href);
    }
  });

  it("gates portal settings by settings:manage and the module", () => {
    expect(hrefs(["portal"], ["settings:manage"])).toContain("/settings/portal");
    expect(hrefs(["portal"], ["portal:manage"])).not.toContain("/settings/portal");
    expect(hrefs(["metering"], ["settings:manage"])).not.toContain("/settings/portal");
  });

  it("shows reading disagreements with Metering and readings:read", () => {
    expect(hrefs(["metering"], ["readings:read"])).toContain("/metering/disagreements");
    expect(hrefs(["portal"], ["readings:read"])).not.toContain("/metering/disagreements");
    expect(hrefs(["metering"], ["meters:read"])).not.toContain("/metering/disagreements");
  });

  it("keeps staff URLs out of the customer portal's /portal/ tree", () => {
    expect(hrefs(["portal", "metering"], ["portal:manage", "readings:read", "settings:manage"]).filter((h) => h.startsWith("/portal/"))).toEqual([]);
    const items = navFor(["metering"], ["readings:read"]);
    expect(currentHref("/metering/disagreements/abc", items)).toBe("/metering/disagreements");
    expect(currentHref("/metering/readings", navFor(["metering"], ["readings:read"]))).toBe("/metering/readings");
  });
});
