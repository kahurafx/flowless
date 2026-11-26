/*
 * Which BWP account serves which UAT scenario (docs/uat.md). Decided from the imported plan and the planned
 * history only, never from live data, so a re-run, or a tester's own work, moves no pick. One account serves
 * one purpose. Pure, no I/O; `uat/*.ts` writes through the API.
 */
import { createHash } from "node:crypto";
import { baseUnits, HISTORY_MONTHS, isEstimated, profileOf, unitsUsed, type HistoryMonth, type HistoryPlan, type PayerProfile } from "./history-plan";
import type { Plan, PlannedAccount } from "./plan";

/** The route whose October bill messages are sent, and where the contact gaps are (so they land in Fallback). */
export const CAMPAIGN_ROUTE = "R-03";
/** The collector `njoki` is limited to this zone's route. */
export const COLLECTOR_ROUTE = "R-02";
/** Monthly units from which two unpaid bills pass the collections disconnection minimum. */
export const ARREARS_MIN_UNITS = 22;

const hash = (key: string): number => createHash("sha256").update(key).digest().readUInt32BE(0);

/** A stable version 4 shaped UUID for a scenario record, so a re-run sends the same ids. */
export function scenarioId(key: string): string {
  const h = createHash("sha256").update(`bwp-uat:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Accounts that stop paying and owe at least two months: they reach the disconnection list. */
const IN_ARREARS: readonly PayerProfile[] = ["never", "lapsed"];

/** The dial after the October reading. */
export const octoberDial = (history: HistoryPlan, number: string): number => {
  const account = history.read.get(number);
  if (!account) throw new Error(`No planned readings for ${number}`);
  const used = HISTORY_MONTHS.reduce((sum, month) => sum + unitsUsed(account, month), 0);
  return (account.baseline + used) % 10 ** account.dialDigits;
};

export function pickScenarios(plan: Plan, history: HistoryPlan) {
  const routeCode = new Map(plan.routes.map((r) => [r.name, r.routeCode]));
  const families = new Set(plan.accounts.flatMap((a) => (a.parent ? [a.parent, a.number] : [])));
  const reserved = new Set([plan.rolloverAccount, ...plan.noBaselineAccounts, ...Object.values(history.scenarios).flat()]);
  const ordered = [...plan.accounts].sort((a, b) => hash(`uat:${a.number}`) - hash(`uat:${b.number}`) || a.number.localeCompare(b.number));
  const used = new Set<string>(reserved);
  const billed = new Set(history.billed);

  const take = (count: number, what: string, wanted: (a: PlannedAccount) => boolean, prefer?: (a: PlannedAccount) => boolean): string[] => {
    const free = ordered.filter((a) => !used.has(a.number) && !families.has(a.number) && wanted(a));
    const sorted = prefer ? [...free.filter(prefer), ...free.filter((a) => !prefer(a))] : free;
    if (sorted.length < count) throw new Error(`BWP UAT data: ${sorted.length} accounts for "${what}", ${count} needed`);
    return sorted.slice(0, count).map((a) => {
      used.add(a.number);
      return a.number;
    });
  };
  const one = (what: string, wanted: (a: PlannedAccount) => boolean, prefer?: (a: PlannedAccount) => boolean) => take(1, what, wanted, prefer)[0]!;

  /** Billed domestic accounts with a dial far enough from its rollover to take more readings. */
  const clean = (a: PlannedAccount) => billed.has(a.number) && a.category === "domestic" && octoberDial(history, a.number) + 500 < 10 ** a.meter!.dialDigits;
  const arrears = (a: PlannedAccount) => clean(a) && IN_ARREARS.includes(profileOf(a.number)) && baseUnits(a.number, a.category) >= ARREARS_MIN_UNITS;
  const paysInFull = (a: PlannedAccount) => clean(a) && profileOf(a.number) === "full";
  const onRoute = (code: string) => (a: PlannedAccount) => routeCode.get(a.route) === code;
  const neverPays = (a: PlannedAccount) => profileOf(a.number) === "never";

  // Collections (D-01 to D-05). Narrowest first.
  const collector = (what: string) => one(what, arrears, onRoute(COLLECTOR_ROUTE));
  const collections = {
    commitmentGood: collector("commitment in good standing"),
    commitmentDefaulted: collector("defaulted commitment"),
    dispute: collector("dispute with a rebate"),
    claimed: one("pending payment claim", arrears, neverPays),
    disagreement: one("reading disagreement in arrears", arrears, neverPays),
    disconnectionJob: one("disconnection job", arrears, neverPays),
    finalBillPending: one("office disconnection", arrears, neverPays),
    writeOff: one("write-off request", arrears, neverPays),
    /** Left eligible on the list for the tester (U-705), with a spare for U-706 and U-708. */
    testerDisconnection: one("tester disconnection", arrears, neverPays),
    testerDispute: collector("tester dispute"),
    testerWriteOff: one("tester write-off", arrears, neverPays),
    testerTerminate: one("tester terminate", arrears),
  };

  const campaign = (a: PlannedAccount) => clean(a) && onRoute(CAMPAIGN_ROUTE)(a);
  const dataQuality = {
    noPhone: take(3, "no phone", campaign),
    placeholderPhone: take(2, "placeholder phone", campaign),
    noCoordinates: take(3, "no coordinates", clean),
    sharedNationalId: take(2, "shared national id", clean),
    wrongRoute: one("zone and route disagree", clean),
    /** Its meter is removed, so it is active with no meter. */
    noMeter: one("active without a meter", clean),
  };

  const messaging = {
    optedOut: one("opted out", campaign),
    failed: one("failed message", campaign),
  };

  const payments = {
    receiptSms: one("payment with a payer phone", paysInFull),
    suspensePhoneOwner: one("suspense candidate by phone", paysInFull),
    claimWrongAccount: one("claim on another account", paysInFull),
    largeReceipt: one("large receipt", paysInFull),
    cancellationPending: one("receipt cancellation waiting", paysInFull),
    cancellationDone: one("cancelled receipt", paysInFull),
    matchedOnly: one("matched, not posted", paysInFull),
    bankNotInStatement: one("bank payment missing from the statement", paysInFull),
    duplicate: one("duplicate M-Pesa", paysInFull),
    testerStatement: take(3, "tester statement rows", paysInFull),
    testerCash: one("tester cash receipt", clean, (a) => profileOf(a.number) === "partial"),
  };

  const billing = {
    creditPending: one("credit note waiting", clean),
    creditIssued: one("credit note issued", clean),
    debitIssued: one("debit note issued", clean),
    revenueCase: one("revenue case", (a) => a.status.service === "disconnected" && a.status.commercial === "active" && !!a.meter),
    testerInvoice: one("tester re-bill", paysInFull),
    testerCreditNote: one("tester credit note", clean),
    testerDisconnect: one("tester disconnect", clean),
  };

  const portal = {
    demo: one("second portal customer", paysInFull),
  };

  const metering = {
    missedVisits: one("missed visits", clean),
    testerNormal: one("tester normal reading", clean),
    testerLower: one("tester lower reading", clean),
    testerDuplicate: one("tester duplicate reading", clean),
    testerEstimate: one("tester estimate", clean),
    testerVoid: one("tester void", clean),
    testerOutcome: one("tester outcome", clean),
    testerReplace: one("tester replace", clean),
  };

  const accounts = {
    testerStatus: one("tester status change", clean),
    testerChangeName: one("tester change of name", clean),
    testerSuccession: one("tester succession", clean),
    testerRelocation: one("tester relocation", clean),
    testerNewMeter: one("tester activation", (a) => a.status.commercial === "pending_payment"),
    disconnected: one("disconnected", (a) => a.status.service === "disconnected" && a.status.commercial === "active"),
  };

  const jobs = {
    repair: one("repair job", clean),
    onHold: one("job on hold", clean),
    inProgress: one("job in progress", clean),
    completed: one("completed job", clean),
    overdue: one("overdue job", clean),
    crew: one("crew job", clean),
    materials: one("materials job", paysInFull),
    testerMaterials: one("tester materials job", paysInFull),
  };

  /** Compared with made-up legacy figures (U-1307); only read. */
  const migration = {
    agrees: take(2, "parallel run, matching", paysInFull),
    differs: one("parallel run, differing", paysInFull),
  };

  // Last, so adding to it moves no other pick.
  const tester = {
    /** For the over-300-unit reading (U-207). */
    overBand: one("tester over the top band", clean),
    /** Two units on the revised tariff (U-405). */
    twoUnits: one("tester two units", clean),
    /** Two credit notes waiting that only U-023 decides. */
    approveNote: one("approval to approve", clean),
    rejectNote: one("approval to reject", clean),
  };

  const routeDma = new Map(plan.routes.map((r) => [r.name, r.dmaCode]));
  /** A closed connection in a DMA, for the illegal-use case the water balance counts (R-02); the first DMA if it has one. */
  const nrw = {
    revenueCase: one(
      "NRW revenue case",
      (a) => a.status.service === "disconnected" && a.status.commercial !== "pending_payment" && !!routeDma.get(a.route),
      (a) => routeDma.get(a.route) === "DMA-01",
    ),
  };

  return { migration, collections, dataQuality, messaging, payments, billing, portal, metering, accounts, jobs, tester, nrw };
}

export type Scenarios = ReturnType<typeof pickScenarios>;

/**
 * A billed domestic account that was read in August or September (the first tariff) with exactly this use:
 * its bill shows scenario S-1 (U-404).
 */
export function billOf(history: HistoryPlan, units: number): { number: string; month: HistoryMonth } | null {
  for (const number of history.billed) {
    const account = history.read.get(number)!;
    if (account.category !== "domestic") continue;
    const month = HISTORY_MONTHS.find((m) => m !== "2026-10" && !isEstimated(account, m) && unitsUsed(account, m) === units);
    if (month) return { number, month };
  }
  return null;
}

/** Every picked account number, for checks. */
export const pickedNumbers = (picks: Scenarios): string[] => Object.values(picks).flatMap((group) => Object.values(group as Record<string, string | string[]>).flat());
