import { describe, expect, it } from "vitest";
import { meterChangeOps, type MeterChangeSpec, type UploadSpec } from "./build";

const photo = (id: string): UploadSpec => ({ id, fileName: `${id}.jpg`, mimeType: "image/jpeg", sizeBytes: 10, path: `attachments/${id}.jpg` });
const spec: MeterChangeSpec = {
  id: "change",
  oldMeterId: "old",
  newMeterId: "new",
  replacedAt: "2026-03-01T08:00:00.000Z",
  reason: "stopped",
  final: { id: "final", value: 900, rolloverConfirmed: false },
  initial: { id: "initial", value: 0 },
  files: [],
};

/** The photo ids named on the record, and where each upload goes. */
function shape(s: MeterChangeSpec) {
  const [replace, ...uploads] = meterChangeOps(s);
  if (replace?.proc !== "metering.installations.replace") throw new Error("the change goes first");
  return {
    final: replace.input.finalReading.photoFileId,
    initial: replace.input.initialReading.photoFileId,
    uploads: uploads.map((o) => (o.proc === "files.upload" ? `${o.input.id}>${o.input.subjectKind}:${o.input.subjectId}` : o.proc)),
  };
}

describe("meter change photos (M-04, M-07)", () => {
  it("names and uploads each dial's photo on its own reading, after the change", () => {
    expect(shape({ ...spec, files: [photo("a"), photo("b")], initialFiles: [photo("c")] })).toEqual({
      final: "a",
      initial: "c",
      uploads: ["a>reading:final", "b>reading:final", "c>reading:initial"],
    });
  });

  it("sends a change with no photos as before", () => {
    expect(shape(spec)).toEqual({ final: undefined, initial: undefined, uploads: [] });
    expect(shape({ ...spec, files: [photo("a")] })).toEqual({ final: "a", initial: undefined, uploads: ["a>reading:final"] });
  });
});
