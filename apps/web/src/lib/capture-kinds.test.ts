import { work } from "@flowless/api";
import { MODULE_KEYS } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { captureFields, captureProblem, captureValue, type CaptureSchema } from "./capture";

/* Every kind's real schema: what the web form holds goes through `captureValue` and must be what the API takes (W-03). */

const KINDS = work.availableKinds([...MODULE_KEYS], "full").filter((k) => k.capture);
const STORE = "0192f7a0-0000-7000-8000-000000000001";

/** Everything a person can fill in, as text. */
const FILLED: Record<string, Record<string, string>> = {
  repair: { workDone: "Clamped the main", materials: "1 clamp" },
  survey: { summary: "No leak" },
  meter_installation: { serial: "M-1", initialReading: "0" },
  meter_change: { oldSerial: "M-1", newSerial: "M-2", finalReading: "1482", initialReading: "0", reason: "Stuck", oldMeter: "faulty", storeId: STORE },
  bulk_reading: { dial: "1500", rollover: "true" },
  disconnection: { method: "valve_closed", finalReading: "01482" },
  reconnection: { dialFound: "1490" },
  illegal_connection: { finding: "bypass", notes: "Bypass behind the meter" },
  dispute_inspection: { finding: "Meter works", meterReading: "1500", meterCondition: "working" },
  connection_survey: { feasibility: "feasible", findings: "Main 10 m away" },
  relocation: { finalReading: "01482", initialReading: "0" },
};

const kind = (key: string) => KINDS.find((k) => k.key === key)!;
const schemaOf = (key: string) => kind(key).capture!.toJSONSchema({ io: "input", unrepresentable: "any" }) as CaptureSchema;
const parsed = (key: string, form: Record<string, string>) => kind(key).capture!.safeParse(captureValue(schemaOf(key), form));

describe("web completion data against every kind's schema (W-03)", () => {
  it("has a filled form for every kind with completion data", () => {
    expect(KINDS.map((k) => k.key).sort()).toEqual(Object.keys(FILLED).sort());
  });

  it.each(Object.keys(FILLED))("%s: a filled form is accepted", (key) => {
    expect(captureProblem(schemaOf(key), FILLED[key]!)).toBeNull();
    expect(parsed(key, FILLED[key]!).error?.issues ?? []).toEqual([]);
  });

  it("disconnection (B-12): the final dial goes in an object, with the rollover confirmation when ticked", () => {
    expect(parsed("disconnection", FILLED.disconnection!).data).toMatchObject({ finalReading: { dial: 1482 } });
    expect(parsed("disconnection", { method: "valve_closed", finalReading: "5", "finalReading::rollover": "true" }).data).toMatchObject({ finalReading: { dial: 5, rollover: true } });
  });

  it("reconnection (B-12): the dial found, 0 included", () => {
    expect(parsed("reconnection", { dialFound: "0" }).data).toMatchObject({ dialFound: { dial: 0 } });
  });

  it("leaves an empty optional dial out, even with the rollover ticked: never 0", () => {
    expect(captureValue(schemaOf("disconnection"), { method: "other", finalReading: "  ", "finalReading::rollover": "true" })).toEqual({ method: "other" });
    expect(captureValue(schemaOf("reconnection"), {})).toEqual({});
    expect(captureValue(schemaOf("dispute_inspection"), { finding: "ok", meterReading: "" })).toEqual({ finding: "ok" });
  });

  it("refuses a non-numeric final dial instead of sending it", () => {
    expect(captureProblem(schemaOf("disconnection"), { method: "other", finalReading: "12a" })).toBe("Final reading: Enter the dial as whole digits, like 01482");
  });

  it("asks for the dial found once: the old `reading` is not offered", () => {
    expect(captureFields(schemaOf("reconnection")).map(([key]) => key)).toEqual(["dialFound", "notes"]);
  });

  it("sends a relocation's readings as text: a name is not what makes a dial", () => {
    expect(captureValue(schemaOf("relocation"), { finalReading: "01482" })).toEqual({ finalReading: "01482" });
  });
});
