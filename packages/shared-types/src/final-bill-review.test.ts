import { describe, expect, it } from "vitest";
import { finalBillRecommendation, isBulkIssuable, type FinalBillReviewFacts } from "./final-bill-review";

const base: FinalBillReviewFacts = {
  pendingStatus: "pending",
  pendingReason: "review_mode",
  billed: false,
  hasDial: true,
  readingStatus: "accepted",
  openDispute: false,
  openDisagreement: false,
  pendingClaim: false,
  reconnected: false,
  meterConsistencyOpen: false,
  historyAvailable: true,
};

describe("finalBillRecommendation", () => {
  const cases: [string, Partial<FinalBillReviewFacts>, string][] = [
    ["a clean pending item is ready", {}, "ready"],
    ["no reading history cannot be priced from the list", { historyAvailable: false }, "needs_history"],
    ["a hold is named before the missing history", { historyAvailable: false, pendingReason: "held_bill" }, "check_hold"],
    ["history does not matter once billed", { historyAvailable: false, pendingStatus: "issued" }, "already_billed"],
    ["issued item", { pendingStatus: "issued" }, "already_billed"],
    ["billed immediately (no queue item)", { pendingStatus: null, pendingReason: null, billed: true }, "already_billed"],
    ["a live bill wins over everything", { billed: true, openDispute: true, reconnected: true }, "already_billed"],
    ["superseded", { pendingStatus: "superseded", reconnected: true }, "superseded"],
    ["skipped", { pendingStatus: "skipped", openDispute: true }, "skipped"],
    ["no queue item and no bill", { pendingStatus: null, pendingReason: null }, "no_final_bill"],
    ["reconnected while still pending", { reconnected: true, openDispute: true }, "reconnected_pending"],
    ["dispute holds even with a dial missing", { openDispute: true, hasDial: false }, "held_by_dispute"],
    ["no dial reason", { pendingReason: "no_dial", hasDial: false }, "needs_dial"],
    ["no dial known", { hasDial: false }, "needs_dial"],
    ["blocked reading", { pendingReason: "reading_blocked", readingStatus: "blocked" }, "check_reading"],
    ["blocked reading without the reason", { readingStatus: "blocked" }, "check_reading"],
    ["open reading disagreement", { openDisagreement: true }, "check_reading"],
    ["payment claim", { pendingClaim: true }, "check_payment"],
    ["meter exception", { meterConsistencyOpen: true }, "check_meter"],
    ["held bill", { pendingReason: "held_bill" }, "check_hold"],
    ["other reason", { pendingReason: "other" }, "check_hold"],
    ["meter beats held bill", { pendingReason: "held_bill", meterConsistencyOpen: true }, "check_meter"],
    ["reading beats meter", { readingStatus: "blocked", meterConsistencyOpen: true }, "check_reading"],
    ["no reading record is not a problem when a dial is stored", { readingStatus: "none" }, "ready"],
  ];
  for (const [name, over, want] of cases) it(name, () => expect(finalBillRecommendation({ ...base, ...over })).toBe(want));

  it("only ready rows are bulk issuable", () => {
    expect(isBulkIssuable("ready")).toBe(true);
    expect(isBulkIssuable("check_hold")).toBe(false);
    expect(isBulkIssuable("needs_history")).toBe(false);
  });
});
