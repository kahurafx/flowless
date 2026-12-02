import { describe, expect, it } from "vitest";
import { jobPhotosRequired, meterChangePhotoIssue, photoRuleRequired, readPhotoRule, readSaveIssue, type ReadingRule } from "./photo-rule";

describe("the reading photo rule on the phone (M-04)", () => {
  it("asks for the photo until the server has said otherwise", () => {
    expect(photoRuleRequired([])).toBe(true);
    expect(photoRuleRequired([{ id: "photos", required: false }])).toBe(false);
    expect(photoRuleRequired([{ id: "photos", required: true }])).toBe(true);
  });

  it("keeps the last value when the rule cannot be read", async () => {
    const off: ReadingRule[] = [{ id: "photos", required: false }];
    const failed = await readPhotoRule(() => Promise.reject(new Error("offline")));
    expect(failed(off)).toBe(off);
    expect(photoRuleRequired(failed([]))).toBe(true);
    const on = await readPhotoRule(async () => ({ required: true }));
    expect(on(off)).toEqual([{ id: "photos", required: true }]);
  });

  const ready = { hasMeter: true, dialEntered: true, dialOk: true, rolloverUnanswered: false, photoRequired: true, photos: 1 };

  it("says why a reading cannot be saved, the photo last", () => {
    expect(readSaveIssue(ready)).toBeNull();
    expect(readSaveIssue({ ...ready, photos: 0 })).toBe("Add a photo of the dial to save");
    expect(readSaveIssue({ ...ready, photos: 0, rolloverUnanswered: true })).toBe("Say whether the dial went round");
    expect(readSaveIssue({ ...ready, photos: 0, dialOk: false })).toBe("Check the dial reading");
    expect(readSaveIssue({ ...ready, photos: 0, dialEntered: false, dialOk: false })).toBe("Enter the dial reading");
    expect(readSaveIssue({ ...ready, hasMeter: false })).toContain("no meter");
  });

  it("saves without a photo when the rule is off", () => {
    expect(readSaveIssue({ ...ready, photoRequired: false, photos: 0 })).toBeNull();
    expect(meterChangePhotoIssue({ photoRequired: false, finalPhotos: 0, initialPhotos: 0 })).toBeNull();
  });

  it("needs a photo of both dials for a meter change", () => {
    const change = (finalPhotos: number, initialPhotos: number) => meterChangePhotoIssue({ photoRequired: true, finalPhotos, initialPhotos });
    expect(change(0, 0)).toContain("both dials");
    expect(change(0, 1)).toContain("old meter");
    expect(change(1, 0)).toContain("new meter");
    expect(change(1, 1)).toBeNull();
  });
});

describe("job photos when a job records a dial (M-04)", () => {
  const on = { kindKey: "bulk_reading", evidencePhotos: 0, photoRule: true, seesRule: true, dialEntered: true };
  it("asks for one photo of the dial while the rule is on", () => {
    expect(jobPhotosRequired(on)).toEqual({ count: 1, forDial: true });
  });
  it("asks only for the kinds whose dial becomes a reading, not a reconnection", () => {
    expect(jobPhotosRequired({ ...on, kindKey: "disconnection" }).count).toBe(1);
    expect(jobPhotosRequired({ ...on, kindKey: "reconnection" }).count).toBe(0);
    expect(jobPhotosRequired({ ...on, kindKey: undefined }).count).toBe(0);
  });
  it("asks for nothing without a dial, with the rule off, or for a member who does not hold the rule", () => {
    expect(jobPhotosRequired({ ...on, dialEntered: false }).count).toBe(0);
    expect(jobPhotosRequired({ ...on, photoRule: false }).count).toBe(0);
    expect(jobPhotosRequired({ ...on, seesRule: false }).count).toBe(0);
  });
  it("does not add to the photos a kind's evidence rule already asks for", () => {
    expect(jobPhotosRequired({ ...on, evidencePhotos: 1 })).toEqual({ count: 1, forDial: false });
    expect(jobPhotosRequired({ ...on, evidencePhotos: 2 })).toEqual({ count: 2, forDial: false });
  });
  it("asks when the phone has never read the rule (it keeps the default of required)", () => {
    expect(jobPhotosRequired({ ...on, photoRule: photoRuleRequired([]) }).count).toBe(1);
  });
});
