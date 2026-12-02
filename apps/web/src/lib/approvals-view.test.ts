import { describe, expect, it } from "vitest";
import { filterApprovals, moduleOfKind } from "./approvals-view";
import { filterComplaints, sortComplaints } from "./complaint-list";

const rows = [
  { kind: "accounts.write_off", kindLabel: "Write-off", title: "Write off KW-001", requester: "Njeri", reasonLabel: "Bad debt", note: null },
  { kind: "billing.adjustment", kindLabel: "Billing adjustment", title: "Credit note", requester: "Juma", reasonLabel: null, note: "double billed" },
];

describe("approvals list filters", () => {
  it("finds the module of a kind", () => expect(moduleOfKind("accounts.write_off")).toBe("accounts"));
  it("searches title, requester, reason and note", () => {
    expect(filterApprovals(rows, { q: "kw-001" })).toHaveLength(1);
    expect(filterApprovals(rows, { q: "juma" })[0]?.kind).toBe("billing.adjustment");
    expect(filterApprovals(rows, { q: "DOUBLE" })).toHaveLength(1);
    expect(filterApprovals(rows, { q: "bad debt" })).toHaveLength(1);
    expect(filterApprovals(rows, { q: "nothing" })).toHaveLength(0);
  });
  it("filters by kind and module together with the search", () => {
    expect(filterApprovals(rows, { module: "billing" })).toHaveLength(1);
    expect(filterApprovals(rows, { kind: "accounts.write_off" })).toHaveLength(1);
    expect(filterApprovals(rows, { module: "billing", kind: "accounts.write_off" })).toHaveLength(0);
    expect(filterApprovals(rows, {})).toHaveLength(2);
  });
});

describe("complaint list", () => {
  const c = [
    { reference: "C-1", customerName: "Amina", accountId: "a", ageHours: 50 },
    { reference: "C-2", customerName: "Baraka", accountId: "b", ageHours: 5 },
  ];
  const number = (r: { accountId: string }) => (r.accountId === "a" ? "KW-0001" : "KW-0002");
  it("searches reference, customer and account number", () => {
    expect(filterComplaints(c, "amina", number)).toHaveLength(1);
    expect(filterComplaints(c, "c-2", number)).toHaveLength(1);
    expect(filterComplaints(c, "kw-0002", number)[0]?.reference).toBe("C-2");
    expect(filterComplaints(c, "", number)).toHaveLength(2);
  });
  it("sorts newest first by default and oldest on request", () => {
    expect(sortComplaints(c, "newest").map((r) => r.reference)).toEqual(["C-2", "C-1"]);
    expect(sortComplaints(c, "oldest").map((r) => r.reference)).toEqual(["C-1", "C-2"]);
  });
});
