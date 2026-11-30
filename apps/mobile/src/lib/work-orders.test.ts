import { describe, expect, it } from "vitest";
import { captureKind, captureProblem, captureValue, checkDial, dueLabel, finishOutcomes, otherMeterKey, outcomeLabel, rankOrders, usesJobBranch } from "./work-orders";
import type { WorkKind, WorkOrder } from "./types";

const order = (over: Partial<WorkOrder>): WorkOrder =>
  ({ id: "o", priority: "normal", status: "pending", dueAt: new Date("2026-01-10"), location: null, assetId: null, assets: [], ...over }) as WorkOrder;

describe("ranking", () => {
  const here = { lat: 0, lng: 0 };
  it("puts a started job first, then priority, then the nearest", () => {
    const ranked = rankOrders(
      [
        order({ id: "far", location: { latitude: 0, longitude: 0.05 } }),
        order({ id: "near", location: { latitude: 0, longitude: 0.001 } }),
        order({ id: "urgent", priority: "urgent", location: { latitude: 0, longitude: 0.5 } }),
        order({ id: "started", status: "in_progress", priority: "low" }),
      ],
      [],
      here,
    );
    expect(ranked.map((r) => r.order.id)).toEqual(["started", "urgent", "near", "far"]);
  });

  it("falls back to the due date without a position", () => {
    const ranked = rankOrders([order({ id: "later", dueAt: new Date("2026-02-01") }), order({ id: "sooner", dueAt: new Date("2026-01-02") })], [], null);
    expect(ranked.map((r) => r.order.id)).toEqual(["sooner", "later"]);
  });

  it("places a job by its asset when it has no position of its own", () => {
    const [r] = rankOrders([order({ assetId: "n1" })], [{ id: "n1", location: { lat: 0, lng: 0.001 } }], here);
    expect(r?.distanceM).toBeGreaterThan(100);
  });
});

describe("finishing", () => {
  it("a route job is done only once every asset is", () => {
    const o = order({ assets: [{ status: "done" }, { status: "pending" }] as WorkOrder["assets"] });
    expect(finishOutcomes(o, { target: "assets" })).toEqual([{ outcome: "done", disabled: true, hint: "1 asset still to do" }, { outcome: "partial" }]);
    expect(finishOutcomes(o, { target: "asset" }).map((x) => x.outcome)).toEqual(["done", "no_fault"]);
  });

  it("collects the completion data a kind needs, and says what is missing", () => {
    const repair = { key: "repair", hasCapture: true };
    expect(captureProblem(repair, { workDone: "  " })).toBe("Fill in: what was done");
    expect(captureProblem(repair, { workDone: "Replaced the coupling" })).toBeNull();
    expect(captureValue(repair, { workDone: " Replaced the coupling " })).toEqual({ workDone: "Replaced the coupling", materials: "" });
    expect(captureProblem({ key: "inspection", hasCapture: false }, {})).toBeNull();
    expect(captureValue({ key: "inspection", hasCapture: false }, {})).toBeUndefined();
    expect(captureProblem({ key: "something_new", hasCapture: true }, {})).toMatch(/Finish it on the web/);
  });

  it("the disconnection form needs the method and the final dial, and sends the dial as an object (B-12)", () => {
    const kind = { key: "disconnection", hasCapture: true };
    expect(captureProblem(kind, {})).toBe("Fill in: how the supply was cut");
    // The dial is mandatory for a metered account only (B-12): known meter = required, no meter or unknown = optional.
    const metered = { meter: { serial: "M1", dialDigits: 5 }, previous: null, history: [] };
    expect(captureProblem(kind, { method: "valve_closed" }, metered)).toBe("Fill in: final dial reading");
    expect(captureProblem(kind, { method: "valve_closed" }, { meter: null, previous: null, history: [] })).toBeNull();
    expect(captureProblem(kind, { method: "valve_closed" })).toBeNull();
    expect(captureValue(kind, { method: "valve_closed" })).toEqual({ method: "valve_closed", notes: "" });
    expect(captureProblem(kind, { method: "tap", finalReading: "120" })).toBe("Choose: how the supply was cut");
    expect(captureProblem(kind, { method: "valve_closed", finalReading: "12.5" })).toMatch(/^Final dial reading: Digits only/);
    expect(captureProblem(kind, { method: "valve_closed", finalReading: "0120" })).toBeNull();
    expect(captureValue(kind, { method: "valve_closed", finalReading: " 0120 " })).toEqual({ method: "valve_closed", finalReading: { dial: 120 }, notes: "" });
    expect(captureValue(kind, { method: "valve_closed", finalReading: "120", "finalReading.rollover": "1", notes: " cut at the valve " })).toEqual({
      method: "valve_closed",
      finalReading: { dial: 120, rollover: true },
      notes: "cut at the valve",
    });
  });

  it("the reconnection dial found is optional and left out when empty", () => {
    const kind = { key: "reconnection", hasCapture: true };
    expect(captureProblem(kind, {})).toBeNull();
    expect(captureValue(kind, {})).toEqual({ notes: "" });
    expect(captureValue(kind, { dialFound: "130" })).toEqual({ dialFound: { dial: 130 }, notes: "" });
  });

  it("asks whether the dial went round when a final dial drops below the last reading, like reading entry", () => {
    const task = { meter: { serial: "M1", dialDigits: 5 }, previous: { value: 99_950, readAt: new Date("2026-10-01T08:00:00Z") }, history: [] };
    const drop = checkDial(task, "20", false, new Date("2026-11-10T08:00:00Z"));
    expect(drop).toMatchObject({ ok: true, value: 20, needsRollover: true });
    expect(checkDial(task, "20", true, new Date("2026-11-10T08:00:00Z"))).toMatchObject({ ok: true, needsRollover: false });
    expect(checkDial(task, "100000", false)).toMatchObject({ ok: false });
    // Without a cached meter the dial is only checked to be a number.
    expect(checkDial(null, "20", false)).toMatchObject({ ok: true, value: 20, needsRollover: false });
    expect(captureValue({ key: "disconnection", hasCapture: true }, { method: "other", finalReading: "20", "finalReading.rollover": "1" }, task)).toMatchObject({ finalReading: { dial: 20, rollover: true } });
  });

  it("only GIS kinds work on the job's branch", () => {
    expect(usesJobBranch({ gis: "logs" } as WorkKind)).toBe(true);
    expect(usesJobBranch({ gis: "none" } as WorkKind)).toBe(false);
    expect(usesJobBranch(undefined)).toBe(false);
  });
});

describe("bulk meter reading capture (M-12)", () => {
  const bulk = { key: "bulk_reading", hasCapture: true, captureOnlyWhenDone: true };

  it("refuses a dial the job's cached meter cannot show, unless the person says the meter was changed (M-12)", () => {
    const meter = { serial: "BULK-1", dialDigits: 5 };
    expect(captureProblem(bulk, { dial: "100000" }, null, meter)).toBe("Dial reading: The dial of meter BULK-1 has 5 digits, so it cannot show 100000.");
    expect(captureProblem(bulk, { dial: "099999" }, null, meter)).toBeNull();
    // Nothing cached (never online, no meters:read, no Metering): any dial, as before.
    expect(captureProblem(bulk, { dial: "100000" }, null, undefined)).toBeNull();
    const changed = { dial: "100000", [otherMeterKey("dial")]: "1" };
    expect(captureProblem(bulk, changed, null, meter)).toBeNull();
    expect(captureValue(bulk, changed)).toEqual({ dial: 100000, notes: "" });
  });

  it("words an unread reading job without claiming a reading or a fault search", () => {
    expect([outcomeLabel("done", bulk), outcomeLabel("partial", bulk), outcomeLabel("no_fault", bulk)]).toEqual(["Job done", "Partly done, no reading", "Not read"]);
    expect(outcomeLabel("no_fault", { captureOnlyWhenDone: false })).toBe("No fault found");
    expect(outcomeLabel("partial", undefined)).toBe("Partly done");
  });

  it("sends the dial as a plain number, with rollover beside it only when confirmed", () => {
    expect(captureValue(bulk, { dial: " 001500 ", notes: " Chamber dry " })).toStrictEqual({ dial: 1500, notes: "Chamber dry" });
    expect(captureValue(bulk, { dial: "12", "dial.rollover": "1" })).toStrictEqual({ dial: 12, rollover: true, notes: "" });
    expect(captureValue(bulk, { dial: "12", "dial.rollover": "" })).toStrictEqual({ dial: 12, notes: "" });
    expect(captureValue(bulk, { dial: "0" })).toStrictEqual({ dial: 0, notes: "" });
  });

  it("needs a dial when done, up to the widest dial there is, whatever the cached round says", () => {
    expect(captureProblem(bulk, {})).toBe("Fill in: dial reading");
    expect(captureProblem(bulk, { dial: "12.5" })).toMatch(/^Dial reading: Digits only/);
    expect(captureProblem(bulk, { dial: "123456789012" })).toBeNull();
    expect(captureProblem(bulk, { dial: "1234567890123" })).toMatch(/12 digits/);
    const narrow = { meter: { serial: "A", dialDigits: 4 }, previous: null, history: [] };
    expect(captureProblem(bulk, { dial: "123456" }, narrow)).toBeNull();
    expect(captureValue(bulk, { dial: "123456" }, narrow)).toStrictEqual({ dial: 123456, notes: "" });
  });

  it("asks for nothing and sends nothing unless the work was done", () => {
    for (const outcome of ["no_fault", "partial"] as const) {
      expect(captureProblem(captureKind(bulk, outcome), {})).toBeNull();
      expect(captureValue(captureKind(bulk, outcome), { dial: "1500", notes: "typed, then changed the result" })).toBeUndefined();
    }
    expect(captureKind(bulk, "done")).toBe(bulk);
    // Other kinds still collect their data whatever the result.
    const repair = { key: "repair", hasCapture: true, captureOnlyWhenDone: false };
    expect(captureKind(repair, "no_fault")).toBe(repair);
  });
});

describe("due", () => {
  it("reads overdue, hours and days", () => {
    const now = new Date("2026-01-10T12:00:00Z").getTime();
    expect(dueLabel("2026-01-10T00:00:00Z", now)).toEqual({ text: "Overdue", overdue: true });
    expect(dueLabel("2026-01-10T15:00:00Z", now)).toEqual({ text: "Due in 3 h", overdue: false });
    expect(dueLabel("2026-01-13T12:00:00Z", now)).toEqual({ text: "Due in 3 d", overdue: false });
  });
});
