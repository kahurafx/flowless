import { DEFAULT_ROLES, type ModuleKey } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { navFor } from "./nav";

const ALL = { kind: "all" } as const;
const LIMITED = { kind: "limited" } as const;
const MODULES: ModuleKey[] = ["accounts", "portal", "migration", "payments"];
const hrefs = (permissions: Parameters<typeof navFor>[1], scope: Parameters<typeof navFor>[2]) => navFor(MODULES, permissions, scope).map((i) => i.href);
const clerk = DEFAULT_ROLES.clerk;

describe("navFor matches the page's own checks (K-03, K-04)", () => {
  it("shows Complaints and Customer portal to a clerk who covers the whole organization", () => {
    const found = hrefs(clerk, ALL);
    expect(found).toContain("/complaints");
    expect(found).toContain("/portal-admin");
  });

  it("hides the portal screens from a clerk limited to some areas (the procedures refuse them)", () => {
    const found = hrefs(clerk, LIMITED);
    expect(found).not.toContain("/complaints");
    expect(found).not.toContain("/portal-admin");
    expect(found).toContain("/accounts");
  });

  it("hides the portal screens without portal:manage whatever the scope", () => {
    expect(hrefs(["accounts:read"], ALL)).not.toContain("/complaints");
  });

  it("hides organization-wide Migration and Payments screens from a limited member", () => {
    const perms = ["migration:read", "payments:read", "payments:reverse"] as const;
    const limited = hrefs(perms, LIMITED);
    for (const h of ["/migration", "/migration/reconciliation", "/migration/baseline", "/migration/parallel-run", "/payments/statements", "/payments/reconciliation"]) {
      expect(hrefs(perms, ALL)).toContain(h);
      expect(limited).not.toContain(h);
    }
    expect(limited).toContain("/payments");
  });

  it("never shows an unlicensed module's screens", () => {
    expect(navFor([], clerk, ALL).map((i) => i.href)).not.toContain("/complaints");
  });
});
