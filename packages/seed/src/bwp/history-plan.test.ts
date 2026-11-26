// Synthetic data only: no value here comes from the real balances file.
import { describe, expect, it } from "vitest";
import {
  buildHistoryPlan,
  darajaTime,
  derivedId,
  dialAt,
  HISTORY_MONTHS,
  isEstimated,
  issueDate,
  PAYMENT_CAP,
  PAYMENT_MONTHS,
  paymentAmount,
  paymentsFor,
  previousMonthEnd,
  profileOf,
  readingAt,
  REASONS,
  SCENARIO_COUNTS,
  statementCsv,
  unitsUsed,
  type PayerProfile,
} from "./history-plan";
import type { PlannedAccount } from "./plan";

function account(i: number, over: Partial<PlannedAccount> = {}): PlannedAccount {
  const number = String(80_000 + i);
  return {
    number,
    route: "ALPHA",
    parent: null,
    customer: number,
    name: "Test",
    category: i % 25 === 0 ? "kiosk" : i % 20 === 0 ? "institution" : "domestic",
    legacyStatus: "ACTIVE",
    status: { commercial: "active", service: "connected" },
    openedDate: "2020-01-01",
    openingMinor: 0n,
    latitude: "0",
    longitude: "0",
    meter: { serial: `T-${number}`, dialDigits: i % 12 === 0 ? 4 : 5, lastReading: 500 + i },
    ...over,
  };
}

const accounts = [
  ...Array.from({ length: 300 }, (_, i) => account(i + 1)),
  account(901, { status: { commercial: "active", service: "disconnected" } }),
  account(902, { status: { commercial: "dormant", service: "disconnected" } }),
  account(903, { status: { commercial: "pending_payment", service: "disconnected" }, meter: null }),
  account(904, { meter: { serial: "T-904", dialDigits: 5, lastReading: null } }),
  account(905, { meter: { serial: "T-905", dialDigits: 4, lastReading: 9985 } }),
];
const source = { accounts, rolloverAccount: "80905", noBaselineAccounts: ["80904"] };
const plan = buildHistoryPlan(source);
const numbers = Array.from({ length: 2_000 }, (_, i) => String(10_000 + i));

describe("who is read and billed", () => {
  it("reads active connected meters only, never the held ones, and leaves kiosks unbilled", () => {
    for (const n of ["80901", "80902", "80903", "80904", "80905"]) {
      expect(plan.read.has(n)).toBe(false);
      expect(plan.billed).not.toContain(n);
    }
    expect(plan.excluded.get("80905")).toBe(REASONS.rollover);
    expect(plan.excluded.get("80904")).toBe(REASONS.noBaseline);
    expect(plan.excluded.get("80025")).toBe(REASONS.kiosk);
    expect(plan.read.has("80025")).toBe(true);
    expect(plan.billed).not.toContain("80025");
    expect(plan.read.size).toBe(300);
    expect(plan.billed.length).toBe(300 - accounts.filter((a) => a.category === "kiosk").length);
  });

  it("gives each scenario its own domestic accounts, the same ones every time", () => {
    const chosen = Object.values(plan.scenarios).flat();
    expect(new Set(chosen).size).toBe(chosen.length);
    for (const [scenario, list] of Object.entries(plan.scenarios)) expect(list).toHaveLength(SCENARIO_COUNTS[scenario as keyof typeof SCENARIO_COUNTS]);
    expect(chosen.every((n) => plan.read.get(n)!.category === "domestic")).toBe(true);
    expect(buildHistoryPlan({ ...source, accounts: [...accounts].reverse() }).scenarios).toEqual(plan.scenarios);
  });
});

describe("consumption", () => {
  it("never runs the dial backwards except at a rollover, and stays within the validation range", () => {
    for (const a of plan.read.values()) {
      let previous = a.baseline;
      for (const month of HISTORY_MONTHS) {
        const units = unitsUsed(a, month);
        const modulus = 10 ** a.dialDigits;
        expect(dialAt(a, month)).toBe((previous + units) % modulus);
        expect(units).toBeLessThan(300);
        previous = dialAt(a, month);
      }
      if (!a.scenario) {
        const used = HISTORY_MONTHS.map((m) => unitsUsed(a, m));
        expect(Math.min(...used)).toBeGreaterThan(0);
        expect(Math.max(...used)).toBeLessThan(Math.min(...used) * 2);
      }
    }
  });

  it("shows zero, high and estimated months where the scenario says", () => {
    const units = (n: string) => HISTORY_MONTHS.map((m) => unitsUsed(plan.read.get(n)!, m));
    expect(units(plan.scenarios.zero_three[0]!)).toEqual([0, 0, 0]);
    const two = units(plan.scenarios.zero_two[0]!);
    expect([two[0]! > 0, two[1], two[2]]).toEqual([true, 0, 0]);
    const [aug, sep, oct] = units(plan.scenarios.high_september[0]!);
    expect(sep!).toBeGreaterThan(aug! * 4);
    expect(sep!).toBeGreaterThan(oct! * 4);
    const estimated = plan.read.get(plan.scenarios.estimate_october[0]!)!;
    expect(HISTORY_MONTHS.map((m) => isEstimated(estimated, m))).toEqual([false, false, true]);
  });

  it("reads on the same working day and time each month, before the bills are dated", () => {
    for (const n of numbers.slice(0, 200)) {
      const times = HISTORY_MONTHS.map((m) => readingAt(n, m));
      for (const [i, at] of times.entries()) {
        expect(at.toISOString().slice(0, 7)).toBe(HISTORY_MONTHS[i]);
        expect(at.toISOString().slice(0, 10) < issueDate(HISTORY_MONTHS[i]!)).toBe(true);
        expect(at.toISOString().slice(8)).toBe(times[0]!.toISOString().slice(8));
      }
    }
  });
});

describe("payments", () => {
  const byProfile = (profile: PayerProfile) => numbers.find((n) => profileOf(n) === profile)!;
  const amounts = (profile: PayerProfile, owed: bigint) => PAYMENT_MONTHS.map((m) => paymentAmount(byProfile(profile), m, owed));

  it("covers every behaviour in roughly its share", () => {
    const share = (p: PayerProfile) => numbers.filter((n) => profileOf(n) === p).length / numbers.length;
    expect(share("full")).toBeGreaterThan(0.45);
    expect(share("never")).toBeGreaterThan(0.07);
    for (const p of ["over", "partial", "lapsed", "late"] as const) expect(share(p)).toBeGreaterThan(0.04);
  });

  it("pays in full, over, in part, then stops, late or never", () => {
    expect(amounts("full", 123_456n)).toEqual([123_456n, 123_456n, 123_456n, 123_456n]);
    expect(amounts("over", 123_456n)[0]).toBe(200_000n);
    for (const part of amounts("partial", 123_456n)) expect(part > 0n && part < 123_456n && part % 1_000n === 0n).toBe(true);
    expect(amounts("lapsed", 5_000n)).toEqual([5_000n, 5_000n, 0n, 0n]);
    expect(amounts("late", 100_500n)).toEqual([0n, 0n, 0n, 50_000n]);
    expect(amounts("never", 123_456n)).toEqual([0n, 0n, 0n, 0n]);
  });

  it("pays nothing on credit, never more than the cap, and never part-pays beyond what is owed", () => {
    for (const n of numbers) {
      for (const owed of [-5n, 0n, 1n, 9_999n, 10_001n, 80_000_000n]) {
        const amount = paymentAmount(n, "2026-09", owed);
        expect(amount >= 0n && amount <= PAYMENT_CAP).toBe(true);
        if (owed <= 0n) expect(amount).toBe(0n);
        if (profileOf(n) === "partial") expect(amount <= (owed > 0n ? owed : 0n)).toBe(true);
      }
    }
  });

  it("dates payments before the month's bills, with unique references and every channel", () => {
    const owed = new Map(numbers.map((n) => [n, 100_000n]));
    const all = PAYMENT_MONTHS.flatMap((m) => paymentsFor(m, owed).map((p) => ({ ...p, month: m })));
    expect(new Set(all.map((p) => p.reference)).size).toBe(all.length);
    expect(new Set(all.map((p) => p.channel))).toEqual(new Set(["mpesa", "cash", "bank"]));
    for (const p of all) {
      const day = darajaTime(p.at);
      expect(day.slice(0, 6)).toBe(p.month.replace("-", ""));
      expect(Number(day.slice(6, 8))).toBeGreaterThanOrEqual(3);
      expect(Number(day.slice(6, 8))).toBeLessThanOrEqual(18);
    }
  });

  it("writes a bank statement without phones", () => {
    const csv = statementCsv([{ number: "801", channel: "bank", reference: "BWP-BK-2609-801", amount: 123_450n, at: new Date("2026-09-03T07:05:00+03:00") }]);
    expect(csv).toBe("Reference,Date,Amount,Account\nBWP-BK-2609-801,2026-09-03,1234.50,801\n");
    expect(darajaTime(new Date("2026-09-03T07:05:09+03:00"))).toBe("20260903070509");
  });
});

describe("ids and dates", () => {
  it("derives stable version 4 ids", () => {
    expect(derivedId("a")).toBe(derivedId("a"));
    expect(derivedId("a")).not.toBe(derivedId("b"));
    expect(derivedId("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("finds the end of the month before", () => {
    expect(["2026-08", "2026-10", "2026-11", "2027-01"].map(previousMonthEnd)).toEqual(["2026-07-31", "2026-09-30", "2026-10-31", "2026-12-31"]);
  });
});
