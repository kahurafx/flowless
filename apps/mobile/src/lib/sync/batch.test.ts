import { describe, expect, it } from "vitest";
import { fixForVisit, isWeak } from "../gps";
import { mergeTasks, type RoundTask } from "../readings";
import type { Op, SyncItem, Transport } from "./ops";
import { SyncFailure } from "./ops";
import { DAY_MS, pruneQueue, summarize } from "./prune";
import { isUnsent, runQueue, syncMessage, type ItemUpdate } from "./queue";

const NOW = Date.parse("2026-03-10T12:00:00.000Z");
const rec = (id: string, sp = id): Op => ({
  proc: "metering.attempts.record",
  input: { id, servicePointId: sp, outcome: "locked_premises", tags: [], note: "", attemptedAt: "2026-03-10T08:00:00.000Z" },
});
const up = (id: string, subjectId: string): Op => ({
  proc: "files.upload",
  input: { id, subjectKind: "reading_attempt", subjectId, fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 1, path: `attachments/${id}.jpg` },
});
const visit = (id: string, over: Partial<SyncItem> = {}): SyncItem => ({
  id: `item-${id}`,
  kind: "attempt",
  assetId: null,
  title: id,
  assetName: "",
  detail: "",
  at: "2026-03-10T08:00:00.000Z",
  status: "queued",
  key: `sp-${id}`,
  taskId: `snap:sp-${id}`,
  ops: [rec(id, `sp-${id}`)],
  ...over,
});
const idOf = (op: Op) => (op.input as { id: string }).id;

function collecting() {
  const state = new Map<string, ItemUpdate>();
  const batches: number[] = [];
  return { state, batches, applyBatch: (patches: readonly [string, ItemUpdate][]) => { batches.push(patches.length); for (const [id, p] of patches) state.set(id, { ...state.get(id), ...p }); } };
}

describe("batches and progress (NF-14)", () => {
  it("hands answers over a batch at a time and reports progress", async () => {
    const items = Array.from({ length: 23 }, (_, i) => visit(String(i)));
    const sink = collecting();
    const progress: number[] = [];
    const run = await runQueue(items, { send: async () => ({ outcome: "applied" }) }, () => undefined, { batchSize: 10, applyBatch: sink.applyBatch, onProgress: (p) => progress.push(p.done) });
    expect(sink.batches).toEqual([10, 10, 3]);
    expect(progress.at(-1)).toBe(23);
    expect(run).toMatchObject({ sent: 23, total: 23, failed: 0, stoppedAt: null });
    expect([...sink.state.values()].every((p) => p.status === "applied" && p.syncedAt)).toBe(true);
  });

  it("stops cleanly between items when told to, keeping what was answered", async () => {
    const items = Array.from({ length: 10 }, (_, i) => visit(String(i)));
    let sent = 0;
    const sink = collecting();
    const run = await runQueue(items, { send: async () => (void sent++, { outcome: "applied" as const }) }, () => undefined, { batchSize: 4, applyBatch: sink.applyBatch, shouldStop: () => sent >= 6 });
    expect(run).toMatchObject({ sent: 6, interrupted: true, stoppedAt: null });
    expect(sink.state.size).toBe(6);
    expect(syncMessage({ stopped: false, pulled: false, sent: 6, refused: false, interrupted: true }).message).toContain("6 uploaded");
  });
});

describe("resuming inside an item", () => {
  it("does not send again the ops the server already answered, and an upload resumes from its checkpoint", async () => {
    const item = visit("a", { ops: [rec("a"), up("f1", "a")] });
    const sent: string[] = [];
    let uploadsSeen = 0;
    const flaky: Transport = {
      async send(op, ctx) {
        sent.push(`${op.proc}:${idOf(op)}:${ctx?.resume ? "resumed" : "fresh"}`);
        if (op.proc === "files.upload" && uploadsSeen++ === 0) {
          ctx?.checkpoint({ url: "https://s3/x", headers: {}, expiresAt: NOW + 1000, putDone: false });
          throw new SyncFailure("lost", "connection");
        }
        return { outcome: "applied" };
      },
    };
    const sink = collecting();
    const first = await runQueue([item], flaky, () => undefined, { applyBatch: sink.applyBatch });
    expect(first.stoppedAt).toBe(item.id);
    const saved = sink.state.get(item.id)!;
    expect(saved).toMatchObject({ status: "failed", tries: 1, progress: { opsDone: 1, upload: { url: "https://s3/x" } } });
    // The app restarts: the item comes back from disk with its progress.
    const again = { ...item, status: saved.status, progress: saved.progress, tries: saved.tries };
    const second = await runQueue([again], flaky, () => undefined, { applyBatch: sink.applyBatch });
    expect(second.sent).toBe(1);
    expect(sent).toEqual(["metering.attempts.record:a:fresh", "files.upload:f1:fresh", "files.upload:f1:resumed"]);
    expect(sink.state.get(item.id)).toMatchObject({ status: "applied" });
  });
});

describe("failures never lose or reorder other items", () => {
  const failing = (bad: Set<string>, kind: "server" | "connection"): Transport => ({
    async send(op) {
      if (bad.has(idOf(op))) throw new SyncFailure("boom", kind);
      return { outcome: "applied" };
    },
  });

  it("a server error on one visit lets visits on other service points through, and holds only its own service point", async () => {
    const items = [visit("1"), visit("2"), visit("3", { key: "sp-2" }), visit("4"), visit("5")];
    const sink = collecting();
    const run = await runQueue(items, failing(new Set(["2"]), "server"), () => undefined, { applyBatch: sink.applyBatch });
    expect(run.stoppedAt).toBeNull();
    expect(run.sent).toBe(3);
    expect(sink.state.get("item-1")?.status).toBe("applied");
    expect(sink.state.get("item-2")?.status).toBe("failed");
    expect(sink.state.has("item-3")).toBe(false); // same service point: waits behind item 2
    expect(["item-4", "item-5"].map((i) => sink.state.get(i)?.status)).toEqual(["applied", "applied"]);
    expect(items.filter((i) => !sink.state.has(i.id) || isUnsent(sink.state.get(i.id)!)).map((i) => i.id)).toEqual(["item-2", "item-3"]);
  });

  it("gives up after several server errors in a row, and a lost connection stops at once", async () => {
    const items = Array.from({ length: 10 }, (_, i) => visit(String(i)));
    const bad = new Set(items.map((i) => idOf(i.ops![0]!)));
    expect((await runQueue(items, failing(bad, "server"), () => undefined, { maxServerFailures: 3 })).stoppedAt).toBe("item-2");
    const offline = await runQueue(items, failing(new Set(["0"]), "connection"), () => undefined);
    expect(offline).toMatchObject({ stoppedAt: "item-0", sent: 0 });
  });

  it("a failed meter change or job holds up everything behind it", async () => {
    const items = [visit("1", { kind: "meter" }), visit("2"), visit("3")];
    const sink = collecting();
    const run = await runQueue(items, failing(new Set(["1"]), "server"), () => undefined, { applyBatch: sink.applyBatch });
    expect(run.sent).toBe(0);
    expect(sink.state.get("item-1")?.status).toBe("failed");
    expect(sink.state.has("item-2")).toBe(false);
  });
});

describe("rejected and conflict answers", () => {
  it("a refused visit stops its own ops with the server's reason and does not hold the rest; a retry resends the refused op", async () => {
    const items = [visit("1", { ops: [rec("1"), up("f1", "1")] }), visit("2")];
    const seen: string[] = [];
    const sink = collecting();
    const run = await runQueue(items, { send: async (op) => (seen.push(idOf(op)), idOf(op) === "f1" ? { outcome: "rejected" as const, reason: "The file is too large" } : { outcome: "applied" as const }) }, () => undefined, { applyBatch: sink.applyBatch });
    expect(run).toMatchObject({ refused: true, sent: 2 });
    expect(sink.state.get("item-1")).toMatchObject({ status: "rejected", error: "The file is too large", progress: { opsDone: 1 } });
    expect(seen).toEqual(["1", "f1", "2"]);
  });

  it("a conflict is synced, not failed: it is counted as under review", async () => {
    const sink = collecting();
    const run = await runQueue([visit("1")], { send: async () => ({ outcome: "conflict", reason: "Another reading exists for this cycle." }) }, () => undefined, { applyBatch: sink.applyBatch });
    expect(run).toMatchObject({ conflicts: 1, refused: false, sent: 1 });
    expect(sink.state.get("item-1")).toMatchObject({ status: "conflict", error: "Another reading exists for this cycle." });
    expect(isUnsent({ status: "conflict" })).toBe(false);
    expect(syncMessage({ stopped: false, pulled: true, sent: 1, refused: false, conflicts: 1 }).message).toContain("under review");
  });
});

describe("pruning (NF-41)", () => {
  const done = (id: string, status: SyncItem["status"], ageDays: number): SyncItem => visit(id, { status, syncedAt: new Date(NOW - ageDays * DAY_MS).toISOString(), at: new Date(NOW - ageDays * DAY_MS).toISOString() });
  it("keeps unsent and refused items for ever, and ages confirmed ones out", () => {
    const q = [visit("u"), done("f", "failed", 30), done("r", "rejected", 30), done("a", "applied", 1), done("old", "applied", 5), done("c", "conflict", 10), done("c2", "conflict", 20), done("d", "dropped", 0)];
    expect(pruneQueue(q, NOW).map((i) => i.id)).toEqual(["item-u", "item-f", "item-r", "item-a", "item-c"]);
  });
  it("caps confirmed items, newest first, and returns the same array when nothing goes", () => {
    const q = Array.from({ length: 500 }, (_, i) => done(String(i), "applied", 0));
    expect(pruneQueue(q, NOW)).toHaveLength(200);
    expect(pruneQueue(q, NOW)[0]).toBe(q[0]);
    const small = [done("1", "applied", 0)];
    expect(pruneQueue(small, NOW)).toBe(small);
  });
  it("summarizes for the sync screen", () => {
    expect(summarize([visit("1"), done("2", "failed", 0), done("3", "rejected", 0), done("4", "conflict", 0), done("5", "applied", 0), done("6", "dropped", 0)])).toEqual({ waiting: 1, failed: 1, rejected: 1, underReview: 1, sent: 1, total: 6 });
  });
});

describe("task state after a visit and a pull (U-02)", () => {
  const task = (id: string, over: Partial<RoundTask> = {}): RoundTask => ({
    id, snapshotId: "snap", routeId: "r", cycleDate: "2026-03-31", servicePointId: id, accountId: "a", accountNumber: id, meterId: "m", walkingSequence: null,
    state: "to_read", lastOutcome: null, meter: { serial: "S", dialDigits: 5 }, previous: null, history: [], ...over,
  });
  it("keeps the phone's state for a visit still in the queue, and the server's for the rest", () => {
    const server = [task("a"), task("b"), task("c", { state: "read", lastOutcome: "read_ok" })];
    const local = [task("a", { state: "read", lastOutcome: "read_ok", pending: true }), task("b"), task("c")];
    const merged = mergeTasks(server, local, [{ status: "queued", taskId: "a" }, { status: "applied", taskId: "b" }]);
    expect(merged.map((t) => [t.id, t.state, !!t.pending])).toEqual([["a", "read", true], ["b", "to_read", false], ["c", "read", false]]);
  });
  it("a refused visit goes back to what the server says, so it can be read again", () => {
    const merged = mergeTasks([task("a")], [task("a", { state: "read", pending: true })], [{ status: "rejected", taskId: "a" }]);
    expect(merged[0]).toMatchObject({ state: "to_read" });
    expect(merged[0]!.pending).toBeUndefined();
  });
  it("keeps a meter change that has not been sent", () => {
    const changed = task("a", { meterId: "m2", meter: { serial: "N", dialDigits: 5 }, previous: { value: 0, readAt: new Date() }, pending: true });
    expect(mergeTasks([task("a")], [changed], [{ status: "failed", taskId: "a" }])[0]).toMatchObject({ meterId: "m2", previous: { value: 0 } });
  });
});

describe("one GPS fix per visit (NF-41)", () => {
  const raw = (accuracyM: number | null, ageMs: number) => ({ lat: -1, lng: 36, accuracyM, takenAt: NOW - ageMs });
  it("reuses a recent trusted fix and asks for a new one otherwise, never watching", async () => {
    let asked = 0;
    const deps = (last: ReturnType<typeof raw> | null) => ({ lastKnown: async () => last, current: async () => (asked++, raw(12, 2000)), now: () => NOW });
    expect(await fixForVisit(deps(raw(10, 20_000)))).toMatchObject({ reused: true, ageS: 20, accuracyM: 10 });
    expect(asked).toBe(0);
    expect(await fixForVisit(deps(raw(80, 20_000)))).toMatchObject({ reused: false });
    expect(await fixForVisit(deps(raw(10, 300_000)))).toMatchObject({ reused: false });
    expect(await fixForVisit(deps(null))).toMatchObject({ reused: false, accuracyM: 12 });
    expect(asked).toBe(3);
    expect(await fixForVisit({ lastKnown: async () => null, current: async () => { throw new Error("no gps"); }, now: () => NOW })).toBeNull();
    expect(isWeak({ accuracyM: 45 })).toBe(true);
    expect(isWeak({ accuracyM: 8 })).toBe(false);
  });
});
