import { describe, expect, it } from "vitest";
import { errorCode, errorKind } from "./errors";

describe("errorKind", () => {
  it("sorts tRPC codes", () => {
    expect(errorKind({ code: "TOO_MANY_REQUESTS" })).toBe("rate_limited");
    expect(errorKind({ code: "PRECONDITION_FAILED" })).toBe("unavailable");
    expect(errorKind({ code: "UNAUTHORIZED" })).toBe("unauthorized");
    expect(errorKind({ code: "NOT_FOUND" })).toBe("not_found");
    expect(errorKind({ code: "CONFLICT" })).toBe("conflict");
    expect(errorKind({ code: "BAD_REQUEST" })).toBe("invalid");
  });
  it("treats anything else as other", () => {
    expect(errorKind(new Error("boom"))).toBe("other");
    expect(errorCode(null)).toBeNull();
  });
});
