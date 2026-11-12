import { describe, expect, it } from "vitest";
import { MAX_PHOTO_BYTES, isUploadable, photoProblem } from "./upload";

describe("photoProblem", () => {
  it("accepts a normal photo", () => {
    expect(photoProblem({ type: "image/jpeg", size: 1_000_000 })).toBeNull();
    expect(photoProblem({ type: "image/heic", size: MAX_PHOTO_BYTES })).toBeNull();
  });
  it("refuses other types, empty files and large files", () => {
    expect(photoProblem({ type: "application/pdf", size: 10 })).toBe("upload.notPhoto");
    expect(photoProblem({ type: "", size: 10 })).toBe("upload.notPhoto");
    expect(photoProblem({ type: "image/png", size: 0 })).toBe("upload.notPhoto");
    expect(photoProblem({ type: "image/png", size: MAX_PHOTO_BYTES + 1 })).toBe("upload.tooBig");
  });
  it("tells a real upload address from the development store", () => {
    expect(isUploadable("https://bucket.s3.example/key?sig=1")).toBe(true);
    expect(isUploadable("memory://abc")).toBe(false);
  });
});
