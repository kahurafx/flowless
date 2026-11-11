import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { visitOps } from "./build";
import type { SyncItem } from "./ops";
import type { RoundTask } from "../readings";
import { confirmedTaskIds, isConfirmed, settleTasks, type StoreState } from "../settle";
import { pruneQueue } from "./prune";
import { isUnsent, runQueue, type ItemUpdate } from "./queue";
// vi.mock calls below are hoisted above this import by Vitest, so the real transport sees the fake server.
import { trpcTransport } from "./transport";

/*
 * A technician's day offline (the Phase 9 done-when, NF-14): 2,000 visits (reads, misses, photos) are
 * queued and sent through the REAL queue and the REAL transport against an in-memory server that behaves
 * like the real one (client-minted ids replay, a photo needs its subject, confirm is idempotent, a second
 * reader's reading is kept and flagged). The phone is killed at random points, the connection and the
 * server fail at random (lost requests, lost responses, 5xx), requests are sent twice, and the server
 * restarts (forgetting its presigned URLs). At the end the server has exactly one attempt and one reading
 * per visit, every photo confirmed once, and nothing in order was violated.
 */

const h = vi.hoisted(() => ({ server: null as unknown, sim: null as unknown }));

type Visit = { id: string; sp: string; reading?: { id: string; value: number }; photo?: { id: string }; cycle: string; reject?: boolean };
type Db = {
  attempts: Map<string, { fp: string; readingId: string | null; photoFileId: string | null }>;
  readings: Map<string, { value: number; flags: string[]; cleared: boolean; attemptId: string }>;
  files: Map<string, { subjectKind: string; subjectId: string; bytes: boolean; status: "pending" | "uploaded"; confirmations: number; announces: number }>;
  log: string[];
  /** Service points that already have another reader's reading this cycle (the conflict case). */
  taken: Set<string>;
};
const emptyDb = (): Db => ({ attempts: new Map(), readings: new Map(), files: new Map(), log: [], taken: new Set() });

const trpcError = (code: string, message: string, httpStatus = 400) => TRPCClientError.from({ error: { message, code: -32600, data: { code, httpStatus } } } as never);

class Sim {
  db: Db = emptyDb();
  /** Presigned URLs the server remembers; a restart forgets them. */
  urls = new Map<string, string>();
  dead = false;
  restarts = 0;
  kills = 0;
  duplicates = 0;
  lost = 0;
  fivexx = 0;
  rejects = new Set<string>();
  constructor(
    readonly rng: () => number,
    readonly rates: { loseRequest: number; loseResponse: number; fivexx: number; kill: number; restart: number; duplicate: number },
  ) {}

  /** Wraps one server call with the faults a phone in the field meets. */
  async call<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.dead) throw new TypeError("Network request failed");
    const r = this.rng();
    const { loseRequest, fivexx, kill, restart, duplicate, loseResponse } = this.rates;
    if (r < kill) {
      this.dead = true;
      this.kills++;
      throw new TypeError("process killed");
    }
    if (r < kill + restart) {
      this.urls.clear();
      this.restarts++;
      throw new TypeError("Network request failed");
    }
    if (r < kill + restart + loseRequest) {
      this.lost++;
      throw new TypeError("Network request failed");
    }
    if (r < kill + restart + loseRequest + fivexx) {
      this.fivexx++;
      throw trpcError("INTERNAL_SERVER_ERROR", "Server error", 503);
    }
    const out = await fn();
    if (this.rng() < duplicate) {
      this.duplicates++;
      await fn();
    }
    if (this.rng() < loseResponse) {
      this.lost++;
      throw new TypeError("Network request failed");
    }
    return out;
  }
}

const fp = (i: { servicePointId: string; outcome: string; attemptedAt: Date | string; cycleDate?: string; reading?: { value: number } }) =>
  JSON.stringify([i.servicePointId, i.outcome, new Date(i.attemptedAt).toISOString(), i.cycleDate, i.reading?.value]);

vi.mock("../api", () => {
  const sim = () => h.sim as Sim;
  const db = () => sim().db;
  return {
    api: {
      metering: {
        attempts: {
          record: {
            mutate: (input: { id: string; servicePointId: string; outcome: string; attemptedAt: Date; cycleDate?: string; photoFileId?: string; reading?: { id: string; value: number } }) =>
              sim().call(async () => {
                if (sim().rejects.has(input.id)) throw trpcError("BAD_REQUEST", "That service point has no meter installed");
                const f = fp(input);
                const earlier = db().attempts.get(input.id);
                if (earlier) {
                  if (earlier.fp !== f) throw trpcError("CONFLICT", "That id was already used for a different request");
                  const r = earlier.readingId ? db().readings.get(earlier.readingId) : undefined;
                  return { replayed: true, reading: r ? { flags: r.flags, cleared: r.cleared } : null };
                }
                let reading: { flags: string[]; cleared: boolean } | null = null;
                if (input.reading) {
                  if (db().readings.has(input.reading.id)) throw trpcError("CONFLICT", "That id is already in use");
                  const flags = db().taken.has(input.servicePointId) ? ["CYCLE_CONFLICT"] : [];
                  reading = { flags, cleared: flags.length === 0 };
                  db().readings.set(input.reading.id, { value: input.reading.value, attemptId: input.id, ...reading });
                }
                db().attempts.set(input.id, { fp: f, readingId: input.reading?.id ?? null, photoFileId: input.photoFileId ?? null });
                db().log.push(`record:${input.id}`);
                return { replayed: false, reading };
              }),
          },
        },
      },
      files: {
        announce: {
          mutate: (input: { id: string; subjectKind: string; subjectId: string }) =>
            sim().call(async () => {
              const subject = input.subjectKind === "reading" ? [...db().readings.keys()].includes(input.subjectId) : db().attempts.has(input.subjectId);
              if (!subject) throw trpcError("NOT_FOUND", "Subject not found", 404);
              let f = db().files.get(input.id);
              if (!f) {
                f = { subjectKind: input.subjectKind, subjectId: input.subjectId, bytes: false, status: "pending", confirmations: 0, announces: 0 };
                db().files.set(input.id, f);
              }
              f.announces++;
              db().log.push(`announce:${input.id}`);
              if (f.status !== "pending") return { file: { status: f.status }, upload: null };
              const url = `https://s3.test/${input.id}/${Math.floor(sim().rng() * 1e9)}`;
              sim().urls.set(url, input.id);
              return { file: { status: "pending" }, upload: { url, headers: { "Content-Type": "image/jpeg", "Content-Length": "10" } } };
            }),
        },
        confirm: {
          mutate: ({ id }: { id: string }) =>
            sim().call(async () => {
              const f = db().files.get(id);
              if (!f || !f.bytes) throw trpcError("PRECONDITION_FAILED", "The file hasn't finished uploading", 412);
              if (f.status !== "uploaded") {
                f.status = "uploaded";
                f.confirmations++;
                db().log.push(`confirm:${id}`);
              }
              return { file: {}, problem: null };
            }),
        },
      },
    },
  };
});

vi.mock("../attachments", () => ({
  fileAt: (path: string) => ({
    exists: true,
    delete: () => undefined,
    upload: (url: string) =>
      (h.sim as Sim).call(async () => {
        const sim = h.sim as Sim;
        const id = sim.urls.get(url);
        if (!id) return { status: 403, body: "", headers: {} };
        sim.db.files.get(id)!.bytes = true;
        void path;
        return { status: 200, body: "", headers: {} };
      }),
  }),
}));
vi.mock("expo-file-system", () => ({ UploadType: { BINARY_CONTENT: 0 } }));

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const uuid = (n: number, tag: number) => `${tag.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function makeDay(count: number, rng: () => number, sim: Sim) {
  const visits: Visit[] = [];
  const items: SyncItem[] = [];
  for (let n = 0; n < count; n++) {
    const read = rng() < 0.7;
    const v: Visit = { id: uuid(n, 1), sp: uuid(n, 2), cycle: "2026-03-31", ...(read ? { reading: { id: uuid(n, 3), value: 100 + n } } : {}), ...(rng() < 0.5 ? { photo: { id: uuid(n, 4) } } : {}) };
    if (rng() < 0.002) v.reject = true;
    if (v.reject) sim.rejects.add(v.id);
    if (read && rng() < 0.03) sim.db.taken.add(v.sp);
    visits.push(v);
    const files = v.photo ? [{ id: v.photo.id, fileName: "p.jpg", mimeType: "image/jpeg" as const, sizeBytes: 10, path: `attachments/${v.photo.id}.jpg` }] : [];
    items.push({
      id: `item-${n}`,
      kind: read ? "reading" : "attempt",
      assetId: null,
      title: "visit",
      assetName: "",
      detail: "",
      at: new Date(Date.UTC(2026, 2, 10, 6, 0, n % 3600)).toISOString(),
      status: "queued",
      key: v.sp,
      taskId: `snap:${v.sp}`,
      ops: visitOps({
        attemptId: v.id,
        servicePointId: v.sp,
        outcome: read ? "read_ok" : "locked_premises",
        tags: [],
        note: "",
        attemptedAt: "2026-03-10T07:00:00.000Z",
        cycleDate: v.cycle,
        ...(v.reading ? { reading: { id: v.reading.id, value: v.reading.value, quality: "good" as const, rolloverConfirmed: false } } : {}),
        files,
      }),
    });
  }
  return { visits, items };
}

/** The phone: the queue lives on "disk"; a kill loses whatever was not saved yet. */
async function liveThroughTheDay(sim: Sim, items: SyncItem[], rng: () => number, afterRun?: (queue: SyncItem[]) => void) {
  let disk: SyncItem[] = JSON.parse(JSON.stringify(items));
  let runs = 0;
  const save = (patches: readonly [string, ItemUpdate][]) => {
    if (sim.dead) return; // the process died before this reached the disk
    const byId = new Map(patches);
    disk = disk.map((i) => (byId.has(i.id) ? { ...i, ...byId.get(i.id)! } : i));
  };
  while (disk.some(isUnsent) && runs++ < 20_000) {
    sim.dead = false; // the app is opened again
    const due = (JSON.parse(JSON.stringify(disk)) as SyncItem[]).filter(isUnsent);
    await runQueue(due, trpcTransport, () => undefined, {
      batchSize: 1 + Math.floor(rng() * 40),
      applyBatch: save,
      shouldStop: () => rng() < 0.003,
    });
    afterRun?.(disk); // the app settles confirmed work before it prunes the queue
    disk = pruneQueue(disk, Date.parse("2026-03-10T12:00:00.000Z"));
  }
  return { disk, runs };
}

beforeEach(() => {
  h.sim = null;
});

describe.each([1, 2, 3])("a full day offline, seed %i", (seed) => {
  it("syncs 2,000 visits with no lost or duplicate readings, photos confirmed once, order kept", async () => {
    const rng = mulberry32(seed * 7919);
    const sim = new Sim(rng, { loseRequest: 0.02, loseResponse: 0.03, fivexx: 0.02, kill: 0.002, restart: 0.001, duplicate: 0.05 });
    h.sim = sim;
    const { visits, items } = makeDay(2000, rng, sim);
    const { disk, runs } = await liveThroughTheDay(sim, items, rng);

    // The faults really happened.
    expect(runs).toBeGreaterThan(20);
    expect(sim.kills).toBeGreaterThan(0);
    expect(sim.duplicates).toBeGreaterThan(20);
    expect(sim.fivexx).toBeGreaterThan(10);
    expect(sim.lost).toBeGreaterThan(20);

    const refused = visits.filter((v) => v.reject);
    const ok = visits.filter((v) => !v.reject);
    // Nothing waits, nothing failed: the only items still on the phone are the ones the server refused, with its reason.
    expect(disk.filter(isUnsent)).toEqual([]);
    const rejected = disk.filter((i) => i.status === "rejected");
    expect(rejected.map((i) => i.key).sort()).toEqual(refused.map((v) => v.sp).sort());
    expect(rejected.every((i) => i.error === "That service point has no meter installed")).toBe(true);

    // Exactly one attempt per visit and one reading per read, none for the refused.
    expect(sim.db.attempts.size).toBe(ok.length);
    for (const v of ok) {
      const a = sim.db.attempts.get(v.id);
      expect(a, `attempt ${v.id}`).toBeTruthy();
      expect(a!.readingId).toBe(v.reading?.id ?? null);
    }
    expect(sim.db.readings.size).toBe(ok.filter((v) => v.reading).length);
    for (const v of refused) expect(sim.db.attempts.has(v.id)).toBe(false);

    // A reading that met another reader's is kept, flagged and not cleared; it shows as under review on the phone.
    const conflicted = [...sim.db.readings.values()].filter((r) => r.flags.includes("CYCLE_CONFLICT"));
    expect(conflicted.length).toBeGreaterThan(0);
    expect(conflicted.every((r) => !r.cleared)).toBe(true);
    const underReview = disk.filter((i) => i.status === "conflict");
    expect(underReview.length).toBeGreaterThan(0);
    expect(underReview.length).toBeLessThanOrEqual(conflicted.length);

    // Photos: every one uploaded and confirmed exactly once; the record came before the announce.
    const photos = ok.filter((v) => v.photo);
    expect(sim.db.files.size).toBe(photos.length);
    for (const v of photos) {
      const f = sim.db.files.get(v.photo!.id)!;
      expect(f.confirmations).toBe(1);
      expect(f.status).toBe("uploaded");
      expect(f.bytes).toBe(true);
      expect(f.subjectKind).toBe(v.reading ? "reading" : "reading_attempt");
      expect(f.subjectId).toBe(v.reading ? v.reading.id : v.id);
      const log = sim.db.log;
      expect(log.indexOf(`record:${v.id}`)).toBeLessThan(log.indexOf(`announce:${v.photo!.id}`));
      expect(log.indexOf(`announce:${v.photo!.id}`)).toBeLessThan(log.indexOf(`confirm:${v.photo!.id}`));
    }
    // Re-announcing happens only because something failed: a quiet run would announce each file once.
    const announces = [...sim.db.files.values()].reduce((n, f) => n + f.announces, 0);
    expect(announces).toBeLessThan(photos.length * 4);
  }, 120_000);
});

describe("clearing the phone after the day (P1b)", () => {
  it("removes every task the server confirmed in full and keeps the rest, with no loss or duplicate", async () => {
    const rng = mulberry32(5);
    const sim = new Sim(rng, { loseRequest: 0.02, loseResponse: 0.03, fivexx: 0.02, kill: 0.002, restart: 0.001, duplicate: 0.05 });
    h.sim = sim;
    const { items } = makeDay(600, rng, sim);
    // One visit the server refuses, for certain.
    sim.rejects.add((items[3]!.ops![0] as { input: { id: string } }).input.id);
    // Some visits stay unsent for good: the phone is offline for them.
    const stuck = new Set(items.filter((_, n) => n % 50 === 7).map((i) => i.id));
    const tasks = items.map((i): RoundTask => ({ id: i.taskId!, snapshotId: "snap", routeId: "r", cycleDate: "2026-03-31", servicePointId: i.key!, accountId: "a", accountNumber: i.key!, meterId: `m-${i.key}`, walkingSequence: null, state: "read", lastOutcome: null, meter: { serial: "S", dialDigits: 5 }, previous: null, history: [] }));
    const when = new Date("2026-03-10T07:01:00.000Z");
    let state: StoreState = { tasks, removed: [], lastReadings: [], done: [] };
    const { disk } = await liveThroughTheDay(sim, items.filter((i) => !stuck.has(i.id)), rng, (q) => {
      state = settleTasks(state, [...q, ...items.filter((i) => stuck.has(i.id))], when);
    });
    const queue = [...disk, ...items.filter((i) => stuck.has(i.id))];
    const out = state;
    const rejectedTask = items[3]!.taskId!;

    const remaining = new Set(out.tasks.map((t) => t.id));
    // After the day only the unconfirmed remain: the unsent, the refused and those under review. Everything else is gone, once.
    for (const i of items) {
      const kept = stuck.has(i.id) || i.taskId === rejectedTask || i.kind === "attempt" || disk.find((d) => d.id === i.id)?.status === "conflict" || disk.find((d) => d.id === i.id)?.status === "stale";
      expect(remaining.has(i.taskId!), i.id).toBe(kept);
    }
    expect(out.tasks.length + out.removed.length).toBe(tasks.length);
    expect(new Set(out.removed.map((r) => r.id)).size).toBe(out.removed.length);
    expect(out.tasks.some((t) => disk.find((i) => i.taskId === t.id)?.status === "conflict")).toBe(true);
    // The server has one attempt per visit it accepted: nothing the phone cleared was lost, nothing doubled.
    expect(sim.db.attempts.size).toBe(items.length - stuck.size - 1);
    // A confirmed miss is on the day's list and its task is still on the round (a retry is possible).
    const confirmedMisses = disk.filter((i) => i.kind === "attempt" && isConfirmed(i) && i.taskId !== rejectedTask);
    expect(confirmedMisses.length).toBeGreaterThan(0);
    for (const i of confirmedMisses) expect(remaining.has(i.taskId!), i.id).toBe(true);
    expect(out.done.length).toBe(items.length - stuck.size - 1);
    // Settling again changes nothing, and pruning the queue much later cannot bring a task back.
    expect(settleTasks(out, queue, when).tasks).toEqual(out.tasks);
    expect(settleTasks(out, pruneQueue(queue, Date.parse("2026-03-20T00:00:00Z")), when).tasks).toEqual(out.tasks);
  }, 60_000);
});

describe("a day with no faults", () => {
  it("sends every visit once, in order, and announces each photo once", async () => {
    const rng = mulberry32(42);
    const sim = new Sim(rng, { loseRequest: 0, loseResponse: 0, fivexx: 0, kill: 0, restart: 0, duplicate: 0 });
    h.sim = sim;
    const { visits, items } = makeDay(300, rng, sim);
    sim.rejects.clear();
    const { disk } = await liveThroughTheDay(sim, items, rng);
    expect(disk.filter(isUnsent)).toEqual([]);
    const order = sim.db.log.filter((l) => l.startsWith("record:")).map((l) => l.slice(7));
    expect(order).toEqual(visits.map((v) => v.id));
    expect([...sim.db.files.values()].every((f) => f.announces === 1 && f.confirmations === 1)).toBe(true);
  });
});

describe("misses stay on the phone until a reading is confirmed (P1c)", () => {
  const taskFor = (i: SyncItem): RoundTask => ({ id: i.taskId!, snapshotId: "snap", routeId: "r", cycleDate: "2026-03-31", servicePointId: i.key!, accountId: "a", accountNumber: i.key!, meterId: `m-${i.key}`, walkingSequence: null, state: "missed", lastOutcome: "locked_premises", meter: { serial: "S", dialDigits: 5 }, previous: null, history: [] });
  const retryOf = (miss: SyncItem, n: number, read: boolean): SyncItem => ({
    ...miss,
    id: `retry-${n}-${read ? "r" : "m"}`,
    kind: read ? "reading" : "attempt",
    status: "queued",
    at: new Date(Date.UTC(2026, 2, 10, 9, 0, n % 3600)).toISOString(),
    ops: visitOps({ attemptId: uuid(n, read ? 11 : 13), servicePointId: miss.key!, outcome: read ? "read_ok" : "customer_refused", tags: [], note: "", attemptedAt: "2026-03-10T09:00:00.000Z", cycleDate: "2026-03-31", ...(read ? { reading: { id: uuid(n, 12), value: 500 + n, quality: "good" as const, rolloverConfirmed: false } } : {}), files: [] }),
  });

  it("keeps a confirmed miss, lets it be retried (also after sync) and settles it only when a reading is confirmed, under faults and duplicate sends", async () => {
    const rng = mulberry32(77);
    const sim = new Sim(rng, { loseRequest: 0.02, loseResponse: 0.03, fivexx: 0.02, kill: 0.002, restart: 0.001, duplicate: 0.1 });
    h.sim = sim;
    const N = 200;
    const base = makeDay(N, rng, sim).items;
    // Every visit is a miss first (the day's first pass found nobody home).
    const misses = base.map((i, n): SyncItem => ({ ...i, kind: "attempt", ops: visitOps({ attemptId: uuid(n, 1), servicePointId: i.key!, outcome: "locked_premises", tags: [], note: "", attemptedAt: "2026-03-10T07:00:00.000Z", cycleDate: "2026-03-31", files: [] }) }));
    sim.db.taken.clear();
    sim.rejects.clear();
    const when = new Date("2026-03-10T10:00:00.000Z");
    let state: StoreState = { tasks: misses.map(taskFor), removed: [], lastReadings: [], done: [] };

    // 1. The misses sync. Every task is still on the phone, and each miss is on the day's list.
    const first = await liveThroughTheDay(sim, misses, rng);
    state = settleTasks(state, first.disk, when);
    expect(first.disk.every(isConfirmed)).toBe(true);
    expect(state.tasks).toHaveLength(N);
    expect(state.removed).toEqual([]);
    expect(state.done).toHaveLength(N);
    expect(state.done.every((d) => d.value === null && d.outcome === "locked_premises" && d.taskId)).toBe(true);
    expect(sim.db.readings.size).toBe(0);

    // 2. A retry of a miss after it synced is another miss: the task still stays.
    const again = misses.slice(0, 50).map((m, n) => retryOf(m, n, false));
    const second = await liveThroughTheDay(sim, again, rng);
    state = settleTasks(state, [...first.disk, ...second.disk], when);
    expect(state.tasks).toHaveLength(N);
    expect(state.done).toHaveLength(N + 50);

    // 3. A reading for the first 120: the retry succeeds, with duplicate sends in flight. Those tasks settle, the rest stay.
    const reads = misses.slice(0, 120).map((m, n) => retryOf(m, 100 + n, true));
    const third = await liveThroughTheDay(sim, reads, rng);
    expect(sim.duplicates).toBeGreaterThan(0);
    state = settleTasks(state, [...first.disk, ...second.disk, ...third.disk], when);
    const settled = new Set(reads.map((r) => r.taskId));
    expect(state.tasks.map((t) => t.id).sort()).toEqual(misses.filter((m) => !settled.has(m.taskId)).map((m) => m.taskId!).sort());
    expect(state.removed.map((r) => r.id).sort()).toEqual([...settled].sort());
    expect(state.done).toHaveLength(N + 50 + 120);
    // The server: one reading per read retry, one attempt per visit, nothing doubled.
    expect(sim.db.readings.size).toBe(120);
    expect(sim.db.attempts.size).toBe(N + 50 + 120);
    // Settling again changes nothing.
    expect(settleTasks(state, [...first.disk, ...second.disk, ...third.disk], when).tasks).toEqual(state.tasks);
  }, 60_000);

  it("keeps a task whose miss is confirmed but whose retry reading is still unsent", () => {
    const miss = { id: "m", kind: "attempt", status: "applied", taskId: "snap:sp", key: "sp" } as SyncItem;
    const read = { id: "r", kind: "reading", status: "queued", taskId: "snap:sp", key: "sp" } as SyncItem;
    expect([...confirmedTaskIds([miss])]).toEqual([]);
    expect([...confirmedTaskIds([miss, read])]).toEqual([]);
    expect([...confirmedTaskIds([miss, { ...read, status: "applied" }])]).toEqual(["snap:sp"]);
  });
});
