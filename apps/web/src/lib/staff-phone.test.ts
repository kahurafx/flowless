import { parsePhone } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { phoneInput, phoneText } from "./staff-phone";

describe("a staff member's phone number (K-07)", () => {
  it("shows stored digits in international form", () => {
    expect(phoneText("254700123456")).toBe("+254700123456");
  });

  it("prefills a form the API reads back as the same number, so saving it unchanged is accepted", () => {
    for (const digits of ["254700123456", "255712345678", "447911123456"]) {
      expect(parsePhone(phoneText(digits), "254")).toEqual({ kind: "valid", digits });
    }
  });

  it("removes the number when nothing is typed", () => {
    expect(phoneInput("   ")).toBeNull();
    expect(phoneInput(" 0700 123 456 ")).toBe("0700 123 456");
  });
});
