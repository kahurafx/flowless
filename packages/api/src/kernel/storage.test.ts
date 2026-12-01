import { describe, expect, it } from "vitest";
import { createS3Storage } from "./storage";

describe("S3 storage (K-08)", () => {
  // The URL is signed before the bytes exist, so a checksum in it would be of an empty body and the store refuses the upload.
  it("presigns an upload without a body checksum", async () => {
    const storage = createS3Storage({ bucket: "b", region: "auto", endpoint: "http://localhost:9000", accessKeyId: "key", secretAccessKey: "secret", forcePathStyle: true });
    const { url } = await storage.presignPut("org/reading/r/f/dial.jpg", { mimeType: "image/jpeg", sizeBytes: 4, expiresInSec: 60 });
    expect(url).toContain("X-Amz-Signature");
    expect(url.toLowerCase()).not.toContain("checksum");
  });
});
