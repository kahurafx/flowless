import { AGEING_DIMENSIONS, DISPUTE_EVENT_KINDS, DISPUTE_OUTCOMES, DISPUTE_STATUSES, WRITE_OFF_KINDS, WRITE_OFF_STATUSES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  AGEING_DIMENSION_LABELS,
  COLLECTIONS_MONEY_KEY_LIST,
  DISPUTE_EVENT_LABELS,
  DISPUTE_OUTCOME_LABELS,
  DISPUTE_STATUS_LABELS,
  DISPUTE_STATUS_TONES,
  REBATE_REASONS,
  WRITE_OFF_KIND_LABELS,
  WRITE_OFF_STATUS_LABELS,
  WRITE_OFF_STATUS_TONES,
  approvalProgress,
  bpText,
  bucketNames,
  decisionFromForm,
  disputeAllowed,
  disputesFromForm,
  disputableDocuments,
  disputeFromDisagreementHref,
  disputesToForm,
  eventAmount,
  findingOf,
  groupByOf,
  groupLabel,
  lastRebateFailure,
  offsetOf,
  percentToBp,
  reasonsFromForm,
  reasonsToForm,
  summarizeMoneySetting,
  upperDaysFromForm,
  upperDaysToForm,
  writeOffFromForm,
  type DecisionForm,
} from "./collections-money-view";

describe("labels cover the shared vocabulary", () => {
  it("has a label for every value", () => {
    for (const s of DISPUTE_STATUSES) {
      expect(DISPUTE_STATUS_LABELS[s]).toBeTruthy();
      expect(DISPUTE_STATUS_TONES[s]).toBeTruthy();
    }
    for (const e of DISPUTE_EVENT_KINDS) expect(DISPUTE_EVENT_LABELS[e]).toBeTruthy();
    for (const o of DISPUTE_OUTCOMES) expect(DISPUTE_OUTCOME_LABELS[o]).toBeTruthy();
    for (const k of WRITE_OFF_KINDS) expect(WRITE_OFF_KIND_LABELS[k]).toBeTruthy();
    for (const s of WRITE_OFF_STATUSES) {
      expect(WRITE_OFF_STATUS_LABELS[s]).toBeTruthy();
      expect(WRITE_OFF_STATUS_TONES[s]).toBeTruthy();
    }
    for (const d of AGEING_DIMENSIONS) expect(AGEING_DIMENSION_LABELS[d]).toBeTruthy();
  });
  it("lists the approval reason codes, each once", () => {
    const codes = REBATE_REASONS.map((r) => r.value);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toContain("BILLING_ERROR");
  });
});

describe("what a case allows next", () => {
  const base = { workOrderId: null, inspectionPending: false, hasFailure: false };
  it("lets an open case be decided, cancelled and inspected", () => {
    const a = disputeAllowed({ ...base, status: "open" });
    expect(a).toMatchObject({ decide: true, cancel: true, requestInspection: true, recordFinding: true, link: true, retryRebate: false });
  });
  it("holds the decision while an inspection is out", () => {
    const a = disputeAllowed({ ...base, status: "open", workOrderId: "w", inspectionPending: true });
    expect(a.decide).toBe(false);
    expect(a.requestInspection).toBe(false);
    expect(a.recordFinding).toBe(true);
  });
  it("offers a retry only for an approved case whose posting failed", () => {
    expect(disputeAllowed({ ...base, status: "approved", hasFailure: true }).retryRebate).toBe(true);
    expect(disputeAllowed({ ...base, status: "approved" }).retryRebate).toBe(false);
    expect(disputeAllowed({ ...base, status: "pending_approval" })).toMatchObject({ decide: false, cancel: false, note: true });
  });
  it("offers nothing on a finished case", () => {
    for (const status of ["closed", "cancelled"] as const) expect(Object.values(disputeAllowed({ ...base, status })).every((v) => v === false)).toBe(true);
  });
  it("finds the latest rebate failure until a later approval or posting", () => {
    expect(lastRebateFailure([{ kind: "rebate_approved", note: null }, { kind: "rebate_failed", note: "No invoice type" }])).toBe("No invoice type");
    expect(lastRebateFailure([{ kind: "rebate_failed", note: "x" }, { kind: "rebate_approved", note: null }])).toBeNull();
    expect(lastRebateFailure([{ kind: "opened", note: null }])).toBeNull();
  });
});

describe("the decision", () => {
  const form = (patch: Partial<DecisionForm>): DecisionForm => ({ outcome: "upheld", billId: "", rebate: { mode: "whole", value: "" }, reasonCode: "BILLING_ERROR", note: "Meter misread", ...patch });
  it("upholds the whole bill with a reason and a note", () => {
    const r = decisionFromForm(form({}), "KES");
    expect(r).toEqual({ ok: true, value: { outcome: "upheld", rebate: undefined, reasonCode: "BILLING_ERROR", note: "Meter misread", billId: undefined } });
  });
  it("turns a typed amount into minor units, never a float", () => {
    const r = decisionFromForm(form({ outcome: "partly", rebate: { mode: "amount", value: "1,250.50" } }), "KES");
    expect(r.ok && r.value.rebate).toEqual({ kind: "amount", amount: 125050n });
  });
  it("turns a percent into basis points", () => {
    const r = decisionFromForm(form({ outcome: "partly", rebate: { mode: "percent", value: "12.5" } }), "KES");
    expect(r.ok && r.value.rebate).toEqual({ kind: "percent", bp: 1250 });
    expect(percentToBp("100")).toBe(10000);
    expect(percentToBp("0")).toBeNull();
    expect(percentToBp("100.01")).toBeNull();
    expect(percentToBp("abc")).toBeNull();
    expect(bpText(1250)).toBe("12.5");
    expect(bpText(10000)).toBe("100");
  });
  it("needs a bill when the case names none, and passes it as the basis", () => {
    expect(decisionFromForm(form({}), "KES", { needsBill: true })).toMatchObject({ ok: false, problems: ["Choose the bill the rebate is taken from"] });
    const r = decisionFromForm(form({ billId: "bill-1" }), "KES", { needsBill: true });
    expect(r.ok && r.value.billId).toBe("bill-1");
    expect(decisionFromForm(form({ outcome: "rejected", reasonCode: "" }), "KES", { needsBill: true }).ok).toBe(true);
  });
  it("rejects without a rebate or a reason code", () => {
    const r = decisionFromForm(form({ outcome: "rejected", reasonCode: "" }), "KES");
    expect(r).toEqual({ ok: true, value: { outcome: "rejected", rebate: undefined, reasonCode: undefined, note: "Meter misread", billId: undefined } });
  });
  it("finds what is missing", () => {
    expect(decisionFromForm(form({ outcome: "" }), "KES")).toMatchObject({ ok: false });
    expect(decisionFromForm(form({ note: " " }), "KES")).toMatchObject({ ok: false, problems: ["Say why"] });
    expect(decisionFromForm(form({ reasonCode: "" }), "KES")).toMatchObject({ ok: false });
    expect(decisionFromForm(form({ outcome: "partly" }), "KES")).toMatchObject({ ok: false });
    expect(decisionFromForm(form({ outcome: "partly", rebate: { mode: "amount", value: "12.345" } }), "KES")).toMatchObject({ ok: false });
  });
});

describe("approval progress and event data", () => {
  it("reads the level a request is waiting at", () => {
    expect(approvalProgress({ status: "pending", level: 1, levels: ["Accountant", "Manager"], decisions: [] })).toBe("Waiting for level 2 of 2: Manager");
    expect(approvalProgress({ status: "approved", level: 1, levels: ["A", "B"], decisions: [] })).toBe("Every level approved");
    expect(approvalProgress({ status: "rejected", level: 0, levels: ["A"], decisions: [] })).toBe("Rejected");
  });
  it("reads a finding from a job and from the office", () => {
    expect(findingOf({ source: "work_order", workOrderId: "w1", workOrderCode: "WO-9", finding: "Meter stuck", meterCondition: "faulty" })).toMatchObject({ source: "work_order", workOrderCode: "WO-9", meterCondition: "faulty" });
    expect(findingOf({ source: "office", finding: "Seen", evidence: "File 4" })).toMatchObject({ source: "office", evidence: "File 4", workOrderId: null });
    expect(findingOf(null).finding).toBeTruthy();
  });
  it("reads an event amount only from digits", () => {
    expect(eventAmount({ amount: "125050" })).toBe(125050n);
    expect(eventAmount({ amount: "12.5" })).toBeNull();
    expect(eventAmount(undefined)).toBeNull();
  });
});

describe("a write-off or waiver request", () => {
  const position = { balance: 500000n, waivablePenalty: 20000n };
  const reasons = [
    { code: "UNCOLLECTABLE", kinds: ["write_off"], maxAmount: "300000" },
    { code: "HARDSHIP", kinds: ["penalty_waiver"] },
  ];
  const ctx = { currency: "KES", position, reasons };
  it("builds a request inside the balance", () => {
    const r = writeOffFromForm({ kind: "write_off", amount: "2,500", reasonCode: "UNCOLLECTABLE", note: "Left town" }, ctx);
    expect(r).toEqual({ ok: true, value: { kind: "write_off", amount: 250000n, reasonCode: "UNCOLLECTABLE", note: "Left town" } });
  });
  it("refuses more than the balance, the penalties standing or the reason's limit", () => {
    expect(writeOffFromForm({ kind: "write_off", amount: "5,000.01", reasonCode: "UNCOLLECTABLE", note: "x" }, ctx)).toMatchObject({ ok: false });
    expect(writeOffFromForm({ kind: "penalty_waiver", amount: "200.01", reasonCode: "HARDSHIP", note: "x" }, ctx)).toMatchObject({ ok: false });
    const over = writeOffFromForm({ kind: "write_off", amount: "3,000.01", reasonCode: "UNCOLLECTABLE", note: "x" }, ctx);
    expect(over).toMatchObject({ ok: false, problems: ["The amount is over the limit set for that reason"] });
  });
  it("refuses a reason that is not for the kind, and a missing note", () => {
    expect(writeOffFromForm({ kind: "write_off", amount: "1", reasonCode: "HARDSHIP", note: "x" }, ctx)).toMatchObject({ ok: false });
    expect(writeOffFromForm({ kind: "write_off", amount: "1", reasonCode: "UNCOLLECTABLE", note: "" }, ctx)).toMatchObject({ ok: false });
  });
  it("says there is nothing to waive when no penalty stands", () => {
    const r = writeOffFromForm({ kind: "penalty_waiver", amount: "1", reasonCode: "HARDSHIP", note: "x" }, { ...ctx, position: { balance: 0n, waivablePenalty: 0n } });
    expect(r).toMatchObject({ ok: false, problems: ["There are no penalty charges standing to waive"] });
  });
});

describe("ageing", () => {
  it("reads the grouping and paging from the URL", () => {
    expect(groupByOf(undefined)).toEqual(["zone"]);
    expect(groupByOf("category,zone,nonsense")).toEqual(["zone", "category"]);
    expect(groupByOf("nonsense")).toEqual(["zone"]);
    expect(offsetOf("100")).toBe(100);
    expect(offsetOf("-1")).toBe(0);
    expect(offsetOf("x")).toBe(0);
  });
  it("labels groups, with a word for none", () => {
    const row = { zoneName: null, categoryName: "Domestic", collectorUserId: null };
    expect(groupLabel(row, "zone", () => "")).toBe("No zone");
    expect(groupLabel(row, "category", () => "")).toBe("Domestic");
    expect(groupLabel(row, "collector", () => "")).toBe("Unassigned");
    expect(groupLabel({ ...row, collectorUserId: "u" }, "collector", () => "Achieng")).toBe("Achieng");
  });
  it("builds the bucket names the API builds", () => {
    expect(bucketNames([0, 30, 60, 90])).toEqual(["Current", "1-30", "31-60", "61-90", "90+"]);
    expect(bucketNames([15])).toEqual(["Up to 15", "15+"]);
  });
  it("parses ascending limits", () => {
    expect(upperDaysFromForm("0, 30, 60 90")).toEqual({ ok: true, value: { upperDays: [0, 30, 60, 90] } });
    expect(upperDaysFromForm("30, 30")).toMatchObject({ ok: false });
    expect(upperDaysFromForm("")).toMatchObject({ ok: false });
    expect(upperDaysFromForm("a")).toMatchObject({ ok: false });
    expect(upperDaysFromForm("4000")).toMatchObject({ ok: false });
    expect(upperDaysFromForm("1,2,3,4,5,6,7,8,9,10,11,12")).toMatchObject({ ok: false });
    expect(upperDaysToForm({ upperDays: [0, 30] })).toBe("0, 30");
  });
});

describe("settings forms round-trip", () => {
  it("the disputes setting", () => {
    const stored = { rebate: { invoiceTypeCode: "CN", maxPercentBp: 5000, maxAmount: "1000000" } };
    const form = disputesToForm(stored, "KES");
    expect(form).toEqual({ invoiceTypeCode: "CN", maxPercent: "50", maxAmount: "10000.00" });
    expect(disputesFromForm(form, "KES")).toEqual({ ok: true, value: stored });
    expect(disputesFromForm({ invoiceTypeCode: "", maxPercent: "100", maxAmount: "" }, "KES")).toEqual({ ok: true, value: { rebate: { invoiceTypeCode: null, maxPercentBp: 10000, maxAmount: null } } });
    expect(disputesFromForm({ invoiceTypeCode: "", maxPercent: "101", maxAmount: "" }, "KES")).toMatchObject({ ok: false });
  });
  it("the write-off reasons", () => {
    const stored = { reasons: [{ code: "UNCOLLECTABLE", label: "Uncollectable", kinds: ["write_off"], maxAmount: "250000", active: true }, { code: "HARDSHIP", label: "Hardship", kinds: ["penalty_waiver", "write_off"], active: false }], invoiceTypeCode: "CN" };
    const form = reasonsToForm(stored, "KES");
    expect(form.reasons[0]).toMatchObject({ code: "UNCOLLECTABLE", writeOff: true, waiver: false, maxAmount: "2500.00" });
    const back = reasonsFromForm(form, "KES");
    expect(back).toEqual({ ok: true, value: { reasons: [stored.reasons[0], { ...stored.reasons[1], kinds: ["write_off", "penalty_waiver"] }], invoiceTypeCode: "CN" } });
  });
  it("refuses bad reason codes, duplicates and a reason with no kind", () => {
    const row = { code: "A_B", label: "L", writeOff: true, waiver: false, maxAmount: "", active: true };
    expect(reasonsFromForm({ reasons: [{ ...row, code: "x" }], invoiceTypeCode: "" }, "KES")).toMatchObject({ ok: false });
    expect(reasonsFromForm({ reasons: [row, row], invoiceTypeCode: "" }, "KES")).toMatchObject({ ok: false });
    expect(reasonsFromForm({ reasons: [{ ...row, writeOff: false }], invoiceTypeCode: "" }, "KES")).toMatchObject({ ok: false });
    expect(reasonsFromForm({ reasons: [{ ...row, maxAmount: "abc" }], invoiceTypeCode: "" }, "KES")).toMatchObject({ ok: false });
  });
  it("names the settings it edits and summarizes each", () => {
    expect(COLLECTIONS_MONEY_KEY_LIST).toContain("collections.ageing");
    expect(COLLECTIONS_MONEY_KEY_LIST).toContain("approvals.collections.dispute_rebate");
    expect(summarizeMoneySetting("collections.ageing", { upperDays: [0, 30] })).toBe("Limits 0, 30 days");
    expect(summarizeMoneySetting("collections.writeOff", { reasons: [1, 2] })).toBe("2 reason codes");
    expect(summarizeMoneySetting("approvals.collections.write_off", { levels: [{}] })).toBe("1 approval level");
  });
});

describe("choosing a bill", () => {
  it("drops voided bills and credit notes", () => {
    const docs = [
      { id: "a", kind: "invoice", reversesDocumentId: null },
      { id: "r", kind: "reversal", reversesDocumentId: "a" },
      { id: "b", kind: "invoice", reversesDocumentId: null },
      { id: "c", kind: "credit_note", reversesDocumentId: null },
      { id: "d", kind: "debit_note", reversesDocumentId: null },
    ];
    expect(disputableDocuments(docs).map((d) => d.id)).toEqual(["b", "d"]);
  });
  it("attaches a disagreement to a new dispute only while it is open", () => {
    expect(disputeFromDisagreementHref("A 1", { id: "x", state: "open" })).toBe("/collections/disputes/new?account=A%201&disagreement=x");
    expect(disputeFromDisagreementHref("A 1", { id: "x", state: "accepted_customer" })).toBe("/collections/disputes/new?account=A%201");
  });
});
