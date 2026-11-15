import type { Permission } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { navFor } from "./nav";

const hrefs = (modules: Parameters<typeof navFor>[0], permissions: Permission[]) => navFor(modules, permissions).map((i) => i.href);

describe("navigation for the NRW balances (Phase 11)", () => {
  it("shows the balances to members with nrw:read when NRW is licensed", () => {
    expect(hrefs(["nrw"], ["nrw:read"])).toContain("/nrw");
    expect(hrefs(["nrw"], ["meters:read"])).not.toContain("/nrw");
    expect(hrefs(["metering"], ["nrw:read"])).not.toContain("/nrw");
  });
});

describe("navigation for NRW settings (Phase 11)", () => {
  it("gates NRW settings by the module and settings:manage", () => {
    expect(hrefs(["nrw"], ["settings:manage"])).toContain("/settings/nrw");
    expect(hrefs(["nrw"], ["meters:read"])).not.toContain("/settings/nrw");
    expect(hrefs(["metering"], ["settings:manage"])).not.toContain("/settings/nrw");
  });
});
