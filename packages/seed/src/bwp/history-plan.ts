/*
 * The BWP billing history (August to October 2026), planned: who is read when and with what dial, who is
 * estimated, who shows zero or high use, who pays what, when and through which channel. Everything comes from a
 * hash of the account number and the month, so the same file always gives the same history. Pure, no I/O;
 * `history.ts` writes it through the API.
 */
import { createHash } from "node:crypto";
import { fromMinor } from "./balances";
import type { Plan, PlannedAccount } from "./plan";

export const HISTORY_MONTHS = ["2026-08", "2026-09", "2026-10"] as const;
export type HistoryMonth = (typeof HISTORY_MONTHS)[number];
/** A month's payments settle what was billed before it, so November settles October. */
export const PAYMENT_MONTHS = [...HISTORY_MONTHS, "2026-11"] as const;
export type PaymentMonth = (typeof PAYMENT_MONTHS)[number];

/** Bills of a month are dated this day. */
export const issueDate = (month: HistoryMonth) => `${month}-28`;
/** The latest date in the history (a November payment): it cannot be seeded before this day. */
export const LAST_HISTORY_DATE = "2026-11-18";
/** The last day of the month before, `2026-07-31` for August. */
export function previousMonthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
}

const hash = (key: string): number => createHash("sha256").update(key).digest().readUInt32BE(0);
const between = (key: string, min: number, max: number) => min + (hash(key) % (max - min + 1));
const two = (n: number) => String(n).padStart(2, "0");

/** A stable version 4 shaped UUID from a key, so a re-run sends the same ids. */
export function derivedId(key: string): string {
  const h = createHash("sha256").update(`bwp-history:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/* ---------- readings (M-02, M-03, M-05, M-10) ---------- */

export type Scenario =
  /** Zero consumption in August, September and October: the meter check is open (M-10). */
  | "zero_three"
  /** Zero in September and October only: one more zero reading opens the meter check (U-304). */
  | "zero_two"
  /** About six times the usual use: flagged ABOVE_RANGE, approved by the supervisor (M-05). */
  | "high_september"
  | "high_october"
  /** Not read: a visit with a reason, billed on estimate (M-03, B-05, B-06). */
  | "estimate_september"
  | "estimate_october";

export const SCENARIO_COUNTS: Readonly<Record<Scenario, number>> = {
  zero_three: 3,
  zero_two: 3,
  high_september: 3,
  high_october: 3,
  estimate_september: 8,
  estimate_october: 8,
};

export interface ReadAccount {
  number: string;
  category: PlannedAccount["category"];
  baseline: number;
  dialDigits: number;
  scenario: Scenario | null;
}

export interface HistoryPlan {
  /** Accounts read every month (unless the scenario says estimate). */
  read: Map<string, ReadAccount>;
  /** Accounts a cycle expects that the history leaves out of billing, with the reason recorded on the cycle. */
  excluded: Map<string, string>;
  /** Accounts that get a bill every month and pay (or do not pay) them. */
  billed: string[];
  scenarios: Record<Scenario, string[]>;
}

export const REASONS = {
  rollover: "Held for UAT U-305: the 4-dial meter is left unread, just under its rollover",
  noBaseline: "No trusted last reading (U-1306): held until a verified reading is recorded",
  kiosk: "Kiosks are on a flat-rate tariff, which usage billing does not price",
} as const;

export function buildHistoryPlan(plan: Pick<Plan, "accounts" | "rolloverAccount" | "noBaselineAccounts">): HistoryPlan {
  const excluded = new Map<string, string>([[plan.rolloverAccount, REASONS.rollover], ...plan.noBaselineAccounts.map((n) => [n, REASONS.noBaseline] as const)]);
  const read = new Map<string, ReadAccount>();
  const billed: string[] = [];
  for (const a of plan.accounts) {
    if (a.status.commercial !== "active" || a.status.service !== "connected" || !a.meter) continue;
    if (excluded.has(a.number) || a.meter.lastReading === null) continue;
    read.set(a.number, { number: a.number, category: a.category, baseline: a.meter.lastReading, dialDigits: a.meter.dialDigits, scenario: null });
    if (a.category === "kiosk") excluded.set(a.number, REASONS.kiosk);
    else billed.push(a.number);
  }
  // Scenarios go to domestic accounts whose high use stays under the 300 unit ceiling.
  const candidates = [...read.values()]
    .filter((a) => a.category === "domestic" && baseUnits(a.number, a.category) >= 10)
    .sort((a, b) => hash(`scenario:${a.number}`) - hash(`scenario:${b.number}`) || a.number.localeCompare(b.number));
  const scenarios = Object.fromEntries(Object.keys(SCENARIO_COUNTS).map((s) => [s, [] as string[]])) as Record<Scenario, string[]>;
  let next = 0;
  for (const [scenario, count] of Object.entries(SCENARIO_COUNTS) as [Scenario, number][]) {
    for (const a of candidates.slice(next, next + count)) {
      a.scenario = scenario;
      scenarios[scenario].push(a.number);
    }
    next += count;
  }
  return { read, excluded, billed: billed.sort(), scenarios };
}

/** The account's usual monthly use, in units. */
export function baseUnits(number: string, category: PlannedAccount["category"]): number {
  const [min, max] = category === "institution" ? [35, 110] : category === "kiosk" ? [20, 70] : [6, 30];
  return between(`base:${number}`, min, max);
}

/** What the account used in a month, whether or not anyone read the meter. */
export function unitsUsed(account: ReadAccount, month: HistoryMonth): number {
  const base = baseUnits(account.number, account.category);
  const { scenario } = account;
  if (scenario === "zero_three" || (scenario === "zero_two" && month !== "2026-08")) return 0;
  if ((scenario === "high_september" && month === "2026-09") || (scenario === "high_october" && month === "2026-10")) return base * 6;
  // Within 15% of usual, far inside the validation's factor of three.
  return Math.max(1, Math.round((base * between(`units:${account.number}:${month}`, 85, 115)) / 100));
}

/** The dial at the month's reading: the baseline plus everything used since (all months, read or not). */
export function dialAt(account: ReadAccount, month: HistoryMonth): number {
  const used = HISTORY_MONTHS.slice(0, HISTORY_MONTHS.indexOf(month) + 1).reduce((sum, m) => sum + unitsUsed(account, m), 0);
  return (account.baseline + used) % 10 ** account.dialDigits;
}

export const isEstimated = (account: ReadAccount, month: HistoryMonth) =>
  (account.scenario === "estimate_september" && month === "2026-09") || (account.scenario === "estimate_october" && month === "2026-10");

export const isHigh = (account: ReadAccount, month: HistoryMonth) =>
  (account.scenario === "high_september" && month === "2026-09") || (account.scenario === "high_october" && month === "2026-10");

/** Between the 21st and 24th, in working hours; the same day and time every month, so intervals are whole months. */
export function readingAt(number: string, month: HistoryMonth): Date {
  const day = between(`readday:${number}`, 21, 24);
  return new Date(`${month}-${day}T${two(between(`readhour:${number}`, 8, 15))}:${two(between(`readminute:${number}`, 0, 59))}:00+03:00`);
}

const MISSES = [
  { outcome: "locked_premises", note: "Gate locked, nobody home" },
  { outcome: "dog_or_hazard", note: "Loose dog in the compound" },
  { outcome: "meter_inaccessible", note: "Meter chamber under stored building stones" },
] as const;
export const missFor = (number: string) => MISSES[hash(`miss:${number}`) % MISSES.length]!;

/* ---------- payments (P-02 to P-05, P-09) ---------- */

export type PayerProfile = "full" | "over" | "partial" | "lapsed" | "late" | "never";

/** Shares out of 100. */
const PROFILES: readonly [PayerProfile, number][] = [["full", 50], ["over", 8], ["partial", 17], ["lapsed", 8], ["late", 7], ["never", 10]];

export function profileOf(number: string): PayerProfile {
  let at = hash(`payer:${number}`) % 100;
  for (const [profile, share] of PROFILES) {
    if (at < share) return profile;
    at -= share;
  }
  throw new Error("Payer shares do not add up to 100");
}

/** The most one history payment takes: under the manual receipt approval threshold (KES 100,000). */
export const PAYMENT_CAP = 6_000_000n;

/** Down to a whole ten shillings. */
const tens = (minor: bigint) => (minor / 1_000n) * 1_000n;

/** What this account pays in this month, in minor units, given what it owed when the month began; 0 for nothing. */
export function paymentAmount(number: string, month: PaymentMonth, owed: bigint): bigint {
  const profile = profileOf(number);
  if (owed <= 0n || profile === "never") return 0n;
  let amount = owed;
  if (profile === "lapsed" && month > "2026-09") return 0n;
  // Nothing until November, then about half: oldest first, it settles the older bills.
  if (profile === "late") amount = month === "2026-11" ? tens(owed / 2n) : 0n;
  // Rounded up to the next 500 shillings, and 500 more: the rest is held as credit.
  if (profile === "over") amount = ((owed + 49_999n) / 50_000n) * 50_000n + 50_000n;
  if (profile === "partial") {
    amount = tens((owed * BigInt(between(`part:${number}:${month}`, 40, 70))) / 100n);
    if (amount < 10_000n) amount = owed < 10_000n ? 0n : 10_000n;
  }
  return amount > PAYMENT_CAP ? PAYMENT_CAP : amount;
}

export type HistoryChannel = "mpesa" | "cash" | "bank";

export function channelOf(number: string, month: PaymentMonth): HistoryChannel {
  const at = hash(`channel:${number}:${month}`) % 100;
  return at < 70 ? "mpesa" : at < 88 ? "cash" : "bank";
}

/** Between the 3rd and the 18th: before the month's bills are raised. */
export function paidAt(number: string, month: PaymentMonth): Date {
  return new Date(`${month}-${two(between(`payday:${number}:${month}`, 3, 18))}T${two(between(`payhour:${number}:${month}`, 7, 19))}:${two(between(`payminute:${number}:${month}`, 0, 59))}:00+03:00`);
}

const CHANNEL_CODE: Record<HistoryChannel, string> = { mpesa: "MP", cash: "RB", bank: "BK" };
export const referenceFor = (number: string, month: PaymentMonth, channel: HistoryChannel) => `BWP-${CHANNEL_CODE[channel]}-${month.slice(2, 4)}${month.slice(5)}-${number}`;

export interface PlannedPayment {
  number: string;
  channel: HistoryChannel;
  reference: string;
  amount: bigint;
  at: Date;
}

/** The month's payments; `owed` is each billed account's balance at the end of the month before. */
export function paymentsFor(month: PaymentMonth, owed: ReadonlyMap<string, bigint>): PlannedPayment[] {
  return [...owed].flatMap(([number, balance]) => {
    const amount = paymentAmount(number, month, balance);
    if (amount === 0n) return [];
    const channel = channelOf(number, month);
    return [{ number, channel, reference: referenceFor(number, month, channel), amount, at: paidAt(number, month) }];
  });
}

/** Daraja's yyyyMMddHHmmss, East Africa Time. */
export const darajaTime = (at: Date) => new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 19).replace(/[-T:]/g, "");

/** The bank statement in the default format (Reference, Date, Amount, Account); no payer phone. */
export function statementCsv(payments: readonly PlannedPayment[]): string {
  const day = (at: Date) => new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
  return `${["Reference,Date,Amount,Account", ...payments.map((p) => `${p.reference},${day(p.at)},${fromMinor(p.amount)},${p.number}`)].join("\n")}\n`;
}
