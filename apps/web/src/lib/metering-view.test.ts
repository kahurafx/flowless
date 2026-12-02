import { describe, expect, it } from "vitest";
import { approvalCaution, boundaryPhotoWarning, canConfirmRollover, canSendPendingPhoto, flagMarks, missingPhotoOffer, needsReview, officePhotoWarning, readingExceptionHref, withoutReadingParam, parseDial, photoDisplay, readingChoiceLabel, reviewActions, statusMoves, unitsText } from "./metering-view";

describe("reading picker labels", () => {
  it("dates a reading in the organization's time zone", () => {
    const r = { value: 1482, readAt: "2026-11-30T21:30:00Z" };
    expect(readingChoiceLabel(r, "en-GB", "Africa/Nairobi")).toBe("1482 on 1 Dec 2026, 00:30");
    expect(readingChoiceLabel(r, "en-GB", "America/New_York")).toBe("1482 on 30 Nov 2026, 16:30");
  });
});

describe("meter status moves", () => {
  it("never offers installed or replaced, which install, remove and replace do", () => {
    expect(statusMoves("in_stock")).toEqual(["issued", "tested", "disposed"]);
    expect(statusMoves("tested")).toEqual(["in_stock", "issued", "disposed"]);
  });
  it("offers nothing for an installed meter and nothing after disposal", () => {
    expect(statusMoves("installed")).toEqual([]);
    expect(statusMoves("disposed")).toEqual([]);
  });
});

describe("reading flags", () => {
  it("words each flag and marks blocking ones", () => {
    const marks = flagMarks(["BELOW_LAST", "ZERO_CONSUMPTION", "MYSTERY"]);
    expect(marks[0]).toMatchObject({ blocking: true, label: "Below the last actual reading" });
    expect(marks[1]).toMatchObject({ blocking: false });
    expect(marks[2]).toMatchObject({ blocking: true, label: "MYSTERY" });
  });
  it("waits for review while valid and not cleared", () => {
    expect(needsReview({ status: "valid", cleared: false })).toBe(true);
    expect(needsReview({ status: "valid", cleared: true })).toBe(false);
    expect(needsReview({ status: "voided", cleared: false })).toBe(false);
  });
  it("offers the rollover confirmation only for a candidate", () => {
    expect(canConfirmRollover({ flags: ["ROLLOVER_CANDIDATE"], rolloverConfirmed: false })).toBe(true);
    expect(canConfirmRollover({ flags: ["ROLLOVER_CANDIDATE"], rolloverConfirmed: true })).toBe(false);
    expect(canConfirmRollover({ flags: ["BELOW_LAST"], rolloverConfirmed: false })).toBe(false);
  });
  it("says what the units are", () => {
    expect(unitsText({ units: 12, previousValue: 100, flags: [] })).toBe("12");
    expect(unitsText({ units: null, previousValue: null, flags: [] })).toBe("First reading");
    expect(unitsText({ units: null, previousValue: 900, flags: ["ROLLOVER_CANDIDATE"] })).toBe("Needs rollover confirmation");
    expect(unitsText({ units: null, previousValue: 900, flags: ["BELOW_LAST"] })).toBe("Below the previous reading");
  });
});

describe("form values", () => {
  it("parses a dial as whole digits within the meter's digits", () => {
    expect(parseDial("01482", 5)).toEqual({ ok: true, value: 1482 });
    expect(parseDial("123456", 5).ok).toBe(false);
    expect(parseDial("12.5").ok).toBe(false);
    expect(parseDial("-3").ok).toBe(false);
    expect(parseDial("").ok).toBe(false);
  });
});

describe("reviewing a reading", () => {
  const waiting = { status: "valid", cleared: false };
  it("offers approve and void only to an approver, on the readings the table offers them", () => {
    expect(reviewActions(waiting, true)).toBe("review");
    expect(reviewActions({ status: "valid", cleared: true }, true)).toBe("void");
    expect(reviewActions({ status: "voided", cleared: false }, true)).toBeNull();
    expect(reviewActions({ status: "superseded", cleared: true }, true)).toBeNull();
    expect(reviewActions(waiting, false)).toBeNull();
  });
  it("cautions where approving clears a reading no check blocks", () => {
    expect(approvalCaution({ ...waiting, flags: ["AGREES_WITH_STAFF"] })).toBe(true);
    expect(approvalCaution({ ...waiting, flags: [] })).toBe(true);
    expect(approvalCaution({ ...waiting, flags: ["BELOW_LAST"] })).toBe(false);
    expect(approvalCaution({ status: "valid", cleared: true, flags: [] })).toBe(false);
  });
});

describe("a reading's photo", () => {
  it("shows what can be shown", () => {
    expect(photoDisplay({ status: "none" }, false)).toBe("none");
    expect(photoDisplay({ status: "pending" }, false)).toBe("pending");
    expect(photoDisplay({ status: "uploaded", url: "https://s3.example/a" }, false)).toBe("image");
    expect(photoDisplay({ status: "uploaded", url: "https://s3.example/a" }, true)).toBe("unshowable");
    expect(photoDisplay({ status: "uploaded", url: "memory://a" }, false)).toBe("no_storage");
  });
  const clerk = { userId: "u1", canCapture: true, canApprove: false };
  const approver = { userId: "u2", canCapture: false, canApprove: true };
  it("lets the reader or an approver send an office entry's pending photo", () => {
    const mine = { source: "office", readerUserId: "u1" };
    expect(canSendPendingPhoto(mine, clerk, false)).toBe(true);
    expect(canSendPendingPhoto(mine, approver, false)).toBe(true);
    expect(canSendPendingPhoto(mine, { ...clerk, userId: "u3" }, false)).toBe(false);
    expect(canSendPendingPhoto(mine, { ...clerk, canCapture: false }, false)).toBe(false);
    expect(canSendPendingPhoto(mine, clerk, true)).toBe(false);
    expect(canSendPendingPhoto(mine, approver, true)).toBe(true);
  });
  it("never takes the place of a phone's or a customer's upload", () => {
    for (const source of ["technician", "customer", "import", "estimate"]) expect(canSendPendingPhoto({ source, readerUserId: "u2" }, approver, false)).toBe(false);
  });
});

describe("office entry without a photo", () => {
  it("warns only when the rule asks for one and none is chosen", () => {
    expect(officePhotoWarning(true, false)).toContain("exception queue");
    expect(officePhotoWarning(true, true)).toBeNull();
    expect(officePhotoWarning(false, false)).toBeNull();
  });
});

describe("meter change without a photo", () => {
  it("warns only when the rule asks for one and none is chosen", () => {
    expect(boundaryPhotoWarning(true, false)).toContain("exception queue");
    expect(boundaryPhotoWarning(true, true)).toBeNull();
    expect(boundaryPhotoWarning(false, false)).toBeNull();
  });
});

describe("missing-photo item in the review dialog", () => {
  it("offers to close it for those who may, says so for those who may not, and nothing without an item", () => {
    expect(missingPhotoOffer("e1", true)).toBe("resolve");
    expect(missingPhotoOffer("e1", false)).toBe("ask");
    expect(missingPhotoOffer(null, true)).toBeNull();
  });
});

describe("exception links to a reading", () => {
  it("routes by the exception type, not by the subject kind", () => {
    const subject = { kind: "reading", ref: "r 1" };
    expect(readingExceptionHref("READING_PHOTO_MISSING", subject)).toBe("/metering/readings?reading=r%201");
    expect(readingExceptionHref("READING_EXCEPTION", subject)).toBe("/metering/readings?reading=r%201");
    expect(readingExceptionHref("READING_DISAGREEMENT", subject)).toBeNull();
    expect(readingExceptionHref("READING_EXCEPTION", { kind: "account", ref: "1" })).toBeNull();
  });
  it("drops only the reading parameter when the dialog closes", () => {
    expect(withoutReadingParam("reading=abc")).toBe("/metering/readings");
    expect(withoutReadingParam("review=1&reading=abc&status=valid")).toBe("/metering/readings?review=1&status=valid");
  });
});
