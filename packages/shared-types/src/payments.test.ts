import { describe, expect, it } from "vitest";
import { canMovePayment, isFinalPaymentState, PAYMENT_FIRST_STATES, PAYMENT_MOVES, PAYMENT_STATES } from "./payments";

describe("payment state machine (P-05)", () => {
  it("names every state of P-05 and a move table for each", () => {
    expect([...PAYMENT_STATES].sort()).toEqual(["allocated", "duplicate", "failed", "initiated", "matched", "pending", "received", "reconciled", "reversed", "unmatched"]);
    expect(Object.keys(PAYMENT_MOVES).sort()).toEqual([...PAYMENT_STATES].sort());
  });

  it("only moves to known states and never back to a start state", () => {
    for (const from of PAYMENT_STATES) for (const to of PAYMENT_MOVES[from]) expect(PAYMENT_STATES).toContain(to);
    for (const from of PAYMENT_STATES) expect(PAYMENT_MOVES[from]).not.toContain("initiated");
  });

  it("starts only in a first state", () => {
    for (const s of PAYMENT_STATES) expect(canMovePayment(null, s)).toBe((PAYMENT_FIRST_STATES as readonly string[]).includes(s));
  });

  it("walks the happy path and refuses shortcuts", () => {
    expect(canMovePayment("received", "matched")).toBe(true);
    expect(canMovePayment("matched", "allocated")).toBe(true);
    expect(canMovePayment("allocated", "reconciled")).toBe(true);
    expect(canMovePayment("received", "allocated")).toBe(false);
    expect(canMovePayment("unmatched", "allocated")).toBe(false);
    expect(canMovePayment("reconciled", "allocated")).toBe(false);
  });

  it("treats failed, reversed and duplicate as final", () => {
    expect(PAYMENT_STATES.filter(isFinalPaymentState).sort()).toEqual(["duplicate", "failed", "reversed"]);
  });
});
