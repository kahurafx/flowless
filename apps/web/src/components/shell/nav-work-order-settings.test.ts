import { describe, expect, it } from "vitest";
import { navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Parameters<typeof navFor>[1]) => navFor(modules, permissions).map((i) => i.href);

describe("navigation for Work order settings (W-02, K-04)", () => {
  it("needs the Work Orders module and settings:manage", () => {
    expect(hrefs(["work-orders"], ["settings:manage"])).toContain("/settings/work-orders");
    expect(hrefs(["work-orders"], ["work_orders:assign"])).not.toContain("/settings/work-orders");
  });

  it("is hidden at work level basic (GIS alone), as the setting is", () => {
    expect(hrefs(["gis"], ["settings:manage"])).not.toContain("/settings/work-orders");
  });
});
