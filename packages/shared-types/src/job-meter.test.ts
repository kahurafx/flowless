import { describe, expect, it } from "vitest";
import { jobDialProblem, readJobMeter, type JobMeterReads } from "./job-meter";

const raisedAt = new Date("2026-11-20T06:00:00Z");
const reads = (installations: Awaited<ReturnType<JobMeterReads["installations"]>>, kind = "bulk"): JobMeterReads => ({
  installations: async () => installations,
  meter: async (meterId) => ({ serial: meterId.toUpperCase(), dialDigits: 8, kind }),
});
const read = (r: JobMeterReads) => readJobMeter(r, { servicePointId: "sp", raisedAt });
const installed = (meterId: string, installedAt: string, removedAt: string | null = null) => ({
  meterId,
  installedAt: new Date(installedAt),
  removedAt: removedAt ? new Date(removedAt) : null,
});

describe("readJobMeter (M-12)", () => {
  it("returns the bulk or master meter that has been on the point since before the job was raised", async () => {
    expect(await read(reads([installed("a", "2026-01-01T00:00:00Z")]))).toEqual({ serial: "A", dialDigits: 8 });
    expect(await read(reads([installed("a", "2026-01-01T00:00:00Z")], "master"))).not.toBeNull();
  });

  it("does not know it when the meter was changed after the job was raised", async () => {
    expect(await read(reads([installed("b", "2026-11-21T00:00:00Z"), installed("a", "2026-01-01T00:00:00Z", "2026-11-21T00:00:00Z")]))).toBeNull();
  });

  it("does not know it with nothing installed, a removed meter or a customer meter", async () => {
    expect(await read(reads([]))).toBeNull();
    expect(await read(reads([installed("a", "2026-01-01T00:00:00Z", "2026-11-25T00:00:00Z")]))).toBeNull();
    expect(await read(reads([installed("a", "2026-01-01T00:00:00Z")], "customer"))).toBeNull();
  });
});

describe("jobDialProblem (M-12)", () => {
  const meter = { serial: "BULK-1", dialDigits: 5 };

  it("refuses only a value the dial cannot show", () => {
    expect(jobDialProblem(meter, "99999")).toBeNull();
    expect(jobDialProblem(meter, "0099999")).toBeNull();
    expect(jobDialProblem(meter, " 100000 ")).toBe("The dial of meter BULK-1 has 5 digits, so it cannot show 100000.");
  });

  it("leaves text that is not whole digits to the form", () => {
    for (const text of ["", "12.5", "-1", "abc"]) expect(jobDialProblem(meter, text)).toBeNull();
  });
});
