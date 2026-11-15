import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { groupOf, queueHref, selectWidgetGroups, summarise, type SummaryRow } from "./exceptions-summary";

const row = (over: Partial<SummaryRow>): SummaryRow => ({
  type: "UNMATCHED_PAYMENT",
  source: "payments",
  status: "open",
  ownerUserId: null,
  bucket: "fresh",
  count: 1,
  ...over,
});

describe("groupOf", () => {
  it("groups by type first, then by raising module", () => {
    expect(groupOf("UNMATCHED_PAYMENT", "payments")).toBe("finance");
    expect(groupOf("REVENUE_CASE", "billing")).toBe("finance");
    expect(groupOf("UNBILLED_ACCOUNT", "billing")).toBe("readings");
    expect(groupOf("NO_BASELINE", "migration")).toBe("readings");
    expect(groupOf("IMPORT_FAILURE", "migration")).toBe("platform");
    expect(groupOf("JOB_FAILURE", "payments")).toBe("platform");
    expect(groupOf("WORK_ORDER_OVERDUE", "work-orders")).toBe("field");
    expect(groupOf("APPROVAL_OVERDUE", "tariffs")).toBeNull();
  });
});

describe("selectWidgetGroups", () => {
  const open = [row({}), row({ type: "WORK_ORDER_OVERDUE", source: "work-orders" })];

  it("shows a group when the scoped list has rows of its sources, whatever else the viewer holds", () => {
    const out = selectWidgetGroups({ permissions: ["exceptions:read"], entitlements: [], open });
    expect(out).toEqual({ shown: ["finance", "field"], clear: [] });
  });

  it("shows an empty group as clear only with a matching read permission and a licensed module", () => {
    const base = { open: [row({})] };
    expect(selectWidgetGroups({ ...base, permissions: ["exceptions:read", "accounts:read"], entitlements: ["accounts"] })).toEqual({ shown: ["finance"], clear: ["readings"] });
    // Permission without the licence, licence without the permission: nothing.
    expect(selectWidgetGroups({ ...base, permissions: ["exceptions:read", "accounts:read"], entitlements: ["gis"] }).clear).toEqual([]);
    expect(selectWidgetGroups({ ...base, permissions: ["exceptions:read"], entitlements: ["accounts", "metering"] }).clear).toEqual([]);
  });

  it("gives Platform health to those who manage settings or integrations, with no licence needed", () => {
    expect(selectWidgetGroups({ open: [], permissions: ["exceptions:read", "integrations:manage"], entitlements: [] }).clear).toEqual(["platform"]);
    expect(selectWidgetGroups({ open: [], permissions: ["exceptions:read"], entitlements: [] })).toEqual({ shown: [], clear: [] });
  });
});

describe("summarise", () => {
  const days = [
    { day: "2026-11-14", raised: 2, resolved: 1 },
    { day: "2026-11-15", raised: 1, resolved: 3 },
  ];
  const open = [
    row({ count: 3, ownerUserId: "me", bucket: "overdue" }),
    row({ type: "REVENUE_CASE", source: "billing", count: 2, ownerUserId: "ann", bucket: "ageing" }),
    row({ type: "JOB_FAILURE", source: "kernel", count: 1 }),
    row({ type: "APPROVAL_OVERDUE", source: "tariffs", count: 4, ownerUserId: "me" }),
  ];
  const s = summarise({ open, days, viewerId: "me" });

  it("counts totals, age, unowned and mine", () => {
    expect(s.total).toBe(10);
    expect(s.byBucket).toEqual({ fresh: 5, ageing: 2, overdue: 3 });
    expect(s.unowned).toBe(1);
    expect(s.mine).toBe(7);
  });

  it("ranks types within a group and keeps ungrouped items out of the groups", () => {
    expect(s.groups.finance).toMatchObject({ count: 5, byType: [{ key: "UNMATCHED_PAYMENT", count: 3, overdue: 3 }, { key: "REVENUE_CASE", count: 2, overdue: 0 }] });
    expect(s.groups.platform?.count).toBe(1);
    expect(Object.values(s.groups).reduce((n, g) => n + g.count, 0)).toBe(6);
  });

  it("ranks modules and owners, unassigned included, and totals the trend", () => {
    expect(s.byModule[0]).toMatchObject({ key: "tariffs", count: 4 });
    expect(s.workload.map((w) => [w.key, w.count])).toEqual([["me", 7], ["ann", 2], [null, 1]]);
    expect(s.trend).toMatchObject({ raised: 3, resolved: 4 });
  });
});

describe("queueHref", () => {
  it("builds grid links with only the filters given", () => {
    expect(queueHref()).toBe("/exceptions/queue");
    expect(queueHref({ type: "LOW_STOCK", age: "overdue" })).toBe("/exceptions/queue?type=LOW_STOCK&age=overdue");
    expect(queueHref({ owner: "Ann Wanjiru" })).toBe("/exceptions/queue?owner=Ann+Wanjiru");
  });
});

// Overview, notifications and module pages link to /exceptions?type= etc.; those land on the grid.
describe("old deep links", () => {
  it("redirect /exceptions with a filter parameter to /exceptions/queue (Next keeps the query)", async () => {
    const redirects = (await nextConfig.redirects?.()) ?? [];
    const ours = redirects.filter((r) => r.source === "/exceptions");
    expect(ours.map((r) => r.has?.[0]).sort((a, b) => String(a?.key).localeCompare(String(b?.key)))).toEqual(
      ["age", "module", "owner", "type"].map((key) => ({ type: "query", key })),
    );
    for (const r of ours) {
      expect(r.destination).toBe("/exceptions/queue");
      expect(r.permanent).toBe(false);
    }
  });
});
