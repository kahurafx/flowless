import { COMMITMENT_STATUSES, EXCLUSION_REASONS, SERVICE_REQUEST_RESULTS, STAGE_ACTIONS, TASK_OUTCOMES, TASK_STATUSES } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import {
  COMMITMENT_STATUS_LABELS,
  EXCLUSION_REASON_LABELS,
  REQUEST_RESULT_LABELS,
  STAFF_OUTCOMES,
  STAGE_ACTION_LABELS,
  TASK_OUTCOME_LABELS,
  TASK_STATUS_LABELS,
  commitmentState,
  pageOf,
  paidPercent,
  scheduleHint,
  splitEvenly,
  sumAmounts,
  taskAgeTone,
  taskSteps,
  taskViewOf,
} from "./collection-tasks-view";

describe("collections labels", () => {
  it("cover every value of the shared vocabulary", () => {
    for (const a of STAGE_ACTIONS) expect(STAGE_ACTION_LABELS[a]).toBeTruthy();
    for (const s of TASK_STATUSES) expect(TASK_STATUS_LABELS[s]).toBeTruthy();
    for (const o of TASK_OUTCOMES) expect(TASK_OUTCOME_LABELS[o]).toBeTruthy();
    for (const c of COMMITMENT_STATUSES) expect(COMMITMENT_STATUS_LABELS[c]).toBeTruthy();
    for (const r of EXCLUSION_REASONS) expect(EXCLUSION_REASON_LABELS[r]).toBeTruthy();
    for (const r of SERVICE_REQUEST_RESULTS) expect(REQUEST_RESULT_LABELS[r]).toBeTruthy();
  });

  it("offers staff only outcomes the API accepts (never the system's)", () => {
    for (const o of STAFF_OUTCOMES) expect(["cleared", "superseded", "disconnected"]).not.toContain(o);
  });
});

describe("task views and steps", () => {
  it("reads the view from the URL, defaulting to open", () => {
    expect(taskViewOf("mine")).toBe("mine");
    expect(taskViewOf("nonsense")).toBe("open");
    expect(taskViewOf(undefined)).toBe("open");
  });

  it("offers steps by status; a closed task offers none", () => {
    expect(taskSteps("open")).toContain("start");
    expect(taskSteps("in_progress")).not.toContain("start");
    expect(taskSteps("done")).toEqual([]);
    expect(taskSteps("cancelled")).toEqual([]);
  });

  it("parses page numbers safely and tones the age", () => {
    expect(pageOf("3")).toBe(3);
    expect(pageOf("-1")).toBe(0);
    expect(pageOf("x")).toBe(0);
    expect(taskAgeTone(2)).toBe("secondary");
    expect(taskAgeTone(8)).toBe("warning");
    expect(taskAgeTone(20)).toBe("destructive");
  });
});

describe("commitment state", () => {
  it("says what an active commitment needs", () => {
    expect(commitmentState({ status: "active", goodStanding: true, missedInstallmentNo: null }).label).toMatch(/good standing/);
    expect(commitmentState({ status: "active", goodStanding: false, missedInstallmentNo: 2 }).label).toBe("Installment 2 missed");
    expect(commitmentState({ status: "defaulted", goodStanding: false, missedInstallmentNo: 2 }).label).toBe("Defaulted");
  });

  it("computes the share paid without floats and caps it", () => {
    expect(paidPercent(250n, 1000n)).toBe(25);
    expect(paidPercent(5000n, 1000n)).toBe(100);
    expect(paidPercent(0n, 0n)).toBe(0);
  });
});

describe("the commitment schedule", () => {
  it("splits a total into installments that add up exactly, the remainder in the first", () => {
    const parts = splitEvenly(1000n, 3, "2026-01-31", 14);
    expect(sumAmounts(parts)).toBe(1000n);
    expect(parts.map((p) => p.amount)).toEqual([334n, 333n, 333n]);
    expect(parts.map((p) => p.dueOn)).toEqual(["2026-01-31", "2026-02-14", "2026-02-28"]);
    expect(splitEvenly(0n, 3, "2026-01-01")).toEqual([]);
  });

  it("finds the problems a form can see before the API does", () => {
    expect(scheduleHint(null, [])).toMatch(/total/);
    expect(scheduleHint(1000n, [])).toMatch(/at least one/);
    expect(scheduleHint(1000n, [{ dueOn: "", amount: 1000n }])).toMatch(/date and an amount/);
    expect(scheduleHint(1000n, [{ dueOn: "2026-01-01", amount: 600n }])).toMatch(/less than/);
    expect(scheduleHint(1000n, [{ dueOn: "2026-01-01", amount: 1200n }])).toMatch(/more than/);
    expect(
      scheduleHint(1000n, [
        { dueOn: "2026-02-01", amount: 500n },
        { dueOn: "2026-01-01", amount: 500n },
      ]),
    ).toMatch(/date order/);
    expect(scheduleHint(1000n, [{ dueOn: "2026-01-01", amount: 1000n }])).toBeNull();
  });
});
