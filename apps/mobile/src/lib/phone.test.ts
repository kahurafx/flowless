import { parsePhone } from "@flowless/shared-types";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";
import { phoneError, shownPhone } from "./phone";

describe("a staff member's number", () => {
  it("shows with a plus, so saving it as shown stores the same number", () => {
    for (const digits of ["254712345678", "447911123456"]) expect(parsePhone(shownPhone(digits))).toEqual({ kind: "valid", digits });
    expect(shownPhone(null)).toBe("");
  });

  it("shows the API's reason, and says so when the API wasn't reached", () => {
    const refused = new TRPCClientError("A phone number has digits only", { result: { error: { code: -32600, message: "A phone number has digits only", data: { code: "BAD_REQUEST" } } } });
    expect(phoneError(refused)).toBe("A phone number has digits only");
    expect(phoneError(new TRPCClientError("Network request failed"))).toContain("Couldn't reach the server");
    expect(phoneError(new Error("boom"))).toContain("Couldn't reach the server");
  });
});
