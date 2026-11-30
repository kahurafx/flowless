import { describe, expect, it } from "vitest";
import { jobMeterTargets, readJobMeters } from "./job-meters";

const raised = new Date("2026-11-20T06:00:00Z");
const order = (id: string, over: Partial<Parameters<typeof jobMeterTargets>[0][number]> = {}) => ({
  id,
  kind: "bulk_reading",
  status: "pending" as const,
  assetModule: "accounts",
  assetId: `sp-${id}`,
  createdAt: raised,
  assignedToUserId: "me",
  ...over,
});

describe("jobMeterTargets (M-12, NF-41)", () => {
  it("asks only about open reading jobs on a service point", () => {
    const orders = [
      order("a"),
      order("b", { status: "completed" }),
      order("c", { status: "submitted" }),
      order("d", { kind: "repair" }),
      order("e", { assetId: null }),
      order("f", { assetModule: "gis" }),
      order("g", { status: "blocked" }),
    ];
    expect(jobMeterTargets(orders, "me").map((t) => t.id)).toEqual(["a", "g"]);
    expect(jobMeterTargets([order("a")], "me")[0]).toEqual({ id: "a", servicePointId: "sp-a", raisedAt: raised });
  });

  it("is capped, with this person's jobs first", () => {
    const orders = [order("x", { assignedToUserId: "other" }), order("a"), order("b")];
    expect(jobMeterTargets(orders, "me", 2).map((t) => t.id)).toEqual(["a", "b"]);
  });
});

describe("readJobMeters (M-12, NF-41)", () => {
  const targets = ["a", "b", "c"].map((id) => ({ id, servicePointId: `sp-${id}`, raisedAt: raised }));
  const reads = {
    installations: async (sp: string) => {
      if (sp === "sp-b") throw new Error("no signal");
      return sp === "sp-c" ? [] : [{ meterId: sp, installedAt: new Date("2026-01-01T00:00:00Z"), removedAt: null }];
    },
    meter: async (meterId: string) => ({ serial: meterId, dialDigits: 8, kind: "bulk" }),
  };
  const old = (id: string) => ({ id, serial: "old", dialDigits: 5 });

  it("replaces what was answered, keeps what could not be read and drops the rest", async () => {
    const apply = await readJobMeters(targets, reads);
    expect(apply([old("a"), old("b"), old("c"), old("gone")])).toEqual([{ id: "a", serial: "sp-a", dialDigits: 8 }, old("b")]);
  });

  it("leaves a job unknown when its first read fails", async () => {
    expect((await readJobMeters(targets, reads))([])).toEqual([{ id: "a", serial: "sp-a", dialDigits: 8 }]);
  });
});
