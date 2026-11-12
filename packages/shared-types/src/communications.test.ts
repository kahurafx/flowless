import { describe, expect, it } from "vitest";
import { billReadySendsFor } from "./communications";

describe("billReadySendsFor (N-01)", () => {
  it("default: every type sends except materials", () => {
    expect(billReadySendsFor({}, "usage")).toBe(true);
    expect(billReadySendsFor(undefined, "penalty")).toBe(true);
    expect(billReadySendsFor({}, "materials")).toBe(false);
  });
  it("a configured code wins either way", () => {
    expect(billReadySendsFor({ materials: true }, "materials")).toBe(true);
    expect(billReadySendsFor({ usage: false }, "usage")).toBe(false);
    expect(billReadySendsFor({ usage: false }, "penalty")).toBe(true);
  });
  it("an unknown code (null) follows the master switch, so it sends", () => {
    expect(billReadySendsFor({ materials: false }, null)).toBe(true);
    expect(billReadySendsFor({}, "never_heard_of_it")).toBe(true);
  });
});
