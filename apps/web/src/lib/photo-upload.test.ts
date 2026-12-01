import { describe, expect, it, vi } from "vitest";
import { NO_STORAGE, isWebAddress, staffPhotoProblem, uploadFile, withPhotoType, type UploadSteps } from "./photo-upload";

const file = new Blob(["12345"], { type: "image/jpeg" });
const target: { url: string; headers: Record<string, string> } = { url: "https://bucket.example/key?sig=1", headers: { "Content-Type": "image/jpeg" } };
const announced = (upload: typeof target | null = target, sizeBytes = 5) => ({ error: null, data: { file: { sizeBytes, mimeType: "image/jpeg" }, upload } });

function steps(change: Partial<UploadSteps> = {}) {
  return {
    announce: vi.fn<UploadSteps["announce"]>(async () => announced()),
    confirm: vi.fn<UploadSteps["confirm"]>(async () => ({ error: null, data: { problem: null } })),
    put: vi.fn<NonNullable<UploadSteps["put"]>>(async () => ({ ok: true })),
    ...change,
  };
}

describe("staffPhotoProblem", () => {
  it("takes photos up to the file service's limit", () => {
    expect(staffPhotoProblem({ type: "image/heic", size: 25 * 1024 * 1024 })).toBeNull();
    expect(staffPhotoProblem({ type: "image/jpeg", size: 25 * 1024 * 1024 + 1 })).toContain("25 MB");
  });
  it("refuses documents, unknown types and empty files", () => {
    expect(staffPhotoProblem({ type: "application/pdf", size: 10 })).not.toBeNull();
    expect(staffPhotoProblem({ type: "image/gif", size: 10 })).not.toBeNull();
    expect(staffPhotoProblem({ type: "image/png", size: 0 })).not.toBeNull();
  });
  it("names an untyped HEIC file, and nothing else", () => {
    expect(withPhotoType(new File(["x"], "IMG_1.HEIC")).type).toBe("image/heic");
    expect(withPhotoType(new File(["x"], "notes.txt")).type).toBe("");
    expect(withPhotoType(new File(["x"], "a.heic", { type: "image/jpeg" })).type).toBe("image/jpeg");
  });
  it("tells a real address from the development store", () => {
    expect(isWebAddress("https://bucket.example/key")).toBe(true);
    expect(isWebAddress("memory://org/reading/key")).toBe(false);
  });
});

describe("uploadFile", () => {
  it("announces, puts and confirms", async () => {
    const s = steps();
    expect(await uploadFile(file, s)).toEqual({ ok: true });
    expect(s.put).toHaveBeenCalledWith(target.url, { method: "PUT", headers: target.headers, body: file });
    expect(s.confirm).toHaveBeenCalledOnce();
  });
  it("stops at a refused announcement", async () => {
    const s = steps({ announce: async () => ({ error: "Record not found" }) });
    expect(await uploadFile(file, s)).toEqual({ ok: false, storageUnavailable: false, message: "Record not found" });
    expect(s.put).not.toHaveBeenCalled();
  });
  it("says when storage is not set up, without sending", async () => {
    const s = steps({ announce: async () => announced({ url: "memory://k", headers: {} }) });
    expect(await uploadFile(file, s)).toEqual({ ok: false, storageUnavailable: true, message: NO_STORAGE });
    expect(s.put).not.toHaveBeenCalled();
  });
  it("does not confirm a failed or dropped PUT", async () => {
    for (const put of [async () => ({ ok: false }), async () => Promise.reject(new Error("offline"))]) {
      const s = steps({ put });
      expect(await uploadFile(file, s)).toMatchObject({ ok: false });
      expect(s.confirm).not.toHaveBeenCalled();
    }
  });
  it("reports a confirm problem and a thrown action", async () => {
    expect(await uploadFile(file, steps({ confirm: async () => ({ error: null, data: { problem: "Add it again." } }) }))).toMatchObject({ ok: false, message: "Add it again." });
    expect(await uploadFile(file, steps({ announce: async () => Promise.reject(new Error("500")) }))).toMatchObject({ ok: false });
  });
  it("treats an already uploaded file as done", async () => {
    const s = steps({ announce: async () => announced(null) });
    expect(await uploadFile(file, s)).toEqual({ ok: true });
    expect(s.put).not.toHaveBeenCalled();
  });
  it("never sends a file over another one's announcement", async () => {
    const s = steps({ announce: async () => announced(target, 9) });
    expect(await uploadFile(file, s)).toMatchObject({ ok: false });
    expect(await uploadFile(file, steps({ announce: async () => announced(null, 9) }))).toMatchObject({ ok: false });
    expect(s.put).not.toHaveBeenCalled();
  });
  it("replaces its own earlier announcement when allowed", async () => {
    const announce = vi.fn<UploadSteps["announce"]>().mockResolvedValueOnce(announced(target, 9)).mockResolvedValueOnce(announced());
    const remove = vi.fn(async () => ({ error: null }));
    expect(await uploadFile(file, steps({ announce, remove }))).toEqual({ ok: true });
    expect(remove).toHaveBeenCalledOnce();
    expect(await uploadFile(file, steps({ announce: async () => announced(target, 9), remove: async () => ({ error: "Only an approver" }) }))).toMatchObject({ ok: false, message: expect.stringContaining("Only an approver") });
  });
});
