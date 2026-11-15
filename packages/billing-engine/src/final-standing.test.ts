import { describe, expect, it } from "vitest";
import { finalBill } from "./index";
import { Sim, TARIFFS } from "./test-fixtures";

/* B-12 with the owner's rule: a final bill charges standing for the gap months only when the caller says the account was billable in them. */

const standing = (s: Sim) => s.a.docs.at(-1)!.lines.filter((l) => l.code === "STANDING").map((l) => l.serviceFrom);

describe("final bill standing for gap months", () => {
  it("charges every gap month by default, and the final month always", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    s.disconnect("2026-04", 9, "K1");
    expect(standing(s)).toEqual(["2026-02", "2026-03", "2026-04"]);
  });

  it("skips the months it is told the account was not billable in, never the final month", () => {
    const s = new Sim();
    s.bill("2026-01", { dial: 0 });
    const r = finalBill(s.a, TARIFFS, "2026-04", { dial: 9, fee: 0n, key: "K2", noStandingMonths: new Set(["2026-02", "2026-04"]) });
    expect(r.outcome.kind).toBe("billed");
    const lines = r.outcome.kind === "billed" ? r.outcome.doc.lines.filter((l) => l.code === "STANDING").map((l) => l.serviceFrom) : [];
    expect(lines).toEqual(["2026-03", "2026-04"]);
  });

  it("units and the usage line do not depend on which months stand", () => {
    const a = new Sim();
    a.bill("2026-01", { dial: 0 });
    const withAll = finalBill(a.a, TARIFFS, "2026-04", { dial: 9, fee: 0n, key: "K3" });
    const withNone = finalBill(a.a, TARIFFS, "2026-04", { dial: 9, fee: 0n, key: "K3", noStandingMonths: new Set(["2026-02", "2026-03"]) });
    const usage = (r: typeof withAll) => (r.outcome.kind === "billed" ? r.outcome.doc.lines.filter((l) => l.code === "USAGE").map((l) => [l.units, l.amount]) : null);
    expect(usage(withNone)).toEqual(usage(withAll));
  });
});
