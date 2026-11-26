/*
 * What is imported from the BWP balances report: the sample, the status mapping and everything the file does not
 * have (phones, meters, readings, coordinates, opening dates), all derived from a hash of the account number, so
 * the same file always gives the same data. Pure, no I/O. The result is the migration CSV files (Q-03).
 */
import { createHash } from "node:crypto";
import { fromMinor, type RepairedRow } from "./balances";

export const CUTOVER = "2026-07-31";
export const PER_ROUTE = 100;
export const EXCLUDED_ROUTES: readonly string[] = ["HOUSE INVESTMENT"];
/** The scheme's centre; routes are clustered around it (about 2 km out, each within about 500 m). */
export const CENTRE = { lat: -1.082398, lng: 36.630657 };
/** Routes (by position in the file) whose zone also gets a DMA. */
const DMA_ROUTES = 3;
/** Connected metered accounts left without a last reading (U-1306). */
export const NO_BASELINE_COUNT = 5;
export const ROLLOVER_BASELINE = 9985;

const hash = (key: string): number => createHash("sha256").update(key).digest().readUInt32BE(0);
const between = (key: string, min: number, max: number) => min + (hash(key) % (max - min + 1));
const byHash = <T>(items: readonly T[], key: (item: T) => string): T[] => [...items].sort((a, b) => hash(key(a)) - hash(key(b)) || key(a).localeCompare(key(b)));

export interface Status {
  commercial: "active" | "dormant" | "pending_payment";
  service: "connected" | "disconnected";
}

/** The owner's mapping: BWP's "sealed" and "terminated" both mean dormant; "disconnected" is an active account cut off. */
export function mapStatus(legacy: string): Status {
  switch (legacy.trim().toUpperCase()) {
    case "ACTIVE":
      return { commercial: "active", service: "connected" };
    case "DISCONNECTED":
      return { commercial: "active", service: "disconnected" };
    case "DORMANT":
    case "SEALED":
    case "TERMINATED":
      return { commercial: "dormant", service: "disconnected" };
    case "PENDING_PAYME":
    case "PENDING_PAYMENT":
      return { commercial: "pending_payment", service: "disconnected" };
    default:
      throw new Error(`Unknown account status "${legacy}" in the balances file`);
  }
}

/** The file's categories on the default categories (MAJISAFI's). */
export function mapCategory(legacy: string): "domestic" | "institution" | "kiosk" {
  const word = legacy.trim().toLowerCase();
  if (word === "domestic") return "domestic";
  if (word === "schools") return "institution";
  if (word === "kiosks") return "kiosk";
  throw new Error(`Unknown category "${legacy}" in the balances file`);
}

const sameName = (name: string) => name.toUpperCase().split(/\s+/).filter(Boolean).sort().join(" ");

/**
 * Genuine families only: child number -> parent number, where the parent is the plain number, the child is that
 * number with a suffix, both are on one route and held in the same name. Renumbered duplicates are never linked.
 */
export function findFamilies(rows: readonly RepairedRow[]): Map<string, string> {
  const ambiguous = new Set(rows.filter((r) => r.number.includes("-")).map((r) => r.number.split("-")[0]!));
  const plain = new Map(rows.filter((r) => /^\d+$/.test(r.number) && !ambiguous.has(r.number)).map((r) => [r.number, r]));
  const parents = new Map<string, string>();
  for (const row of rows) {
    const m = /^(\d+)[A-Z]\d*$/.exec(row.number);
    const parent = m ? plain.get(m[1]!) : undefined;
    if (parent && parent.route === row.route && sameName(parent.name) === sameName(row.name)) parents.set(row.number, parent.number);
  }
  return parents;
}

const sign = (v: bigint) => (v > 0n ? "positive" : v < 0n ? "negative" : "zero");

/**
 * `size` accounts of each route, by hash order, after first taking: up to two families, some of every status the
 * route has, some zero and negative balances, and any schools and kiosks.
 */
export function selectSample(rows: readonly RepairedRow[], size = PER_ROUTE): RepairedRow[] {
  const families = findFamilies(rows);
  const withChildren = new Set(families.values());
  const routes = [...new Set(rows.map((r) => r.route))].filter((r) => !EXCLUDED_ROUTES.includes(r));
  return routes.flatMap((route) => {
    const own = byHash(rows.filter((r) => r.route === route), (r) => `pick:${r.number}`);
    if (own.length < size) throw new Error(`Route ${route} has ${own.length} usable accounts, fewer than ${size}`);
    const chosen = new Set<RepairedRow>();
    const take = (candidates: readonly RepairedRow[], atLeast: number) => {
      let have = candidates.filter((c) => chosen.has(c)).length;
      for (const c of candidates) {
        if (have >= atLeast || chosen.size >= size) break;
        if (!chosen.has(c)) {
          chosen.add(c);
          have += 1;
        }
      }
    };
    const parents = own.filter((r) => withChildren.has(r.number));
    let taken = 0;
    for (const parent of parents) {
      const members = [parent, ...own.filter((r) => families.get(r.number) === parent.number)];
      if (members.length > 5 || chosen.size + members.length > size) continue;
      take(members, members.length);
      if (++taken === 2) break;
    }
    for (const status of [...new Set(own.map((r) => r.status))].sort()) take(own.filter((r) => r.status === status), 3);
    take(own.filter((r) => sign(r.balanceMinor) === "negative"), 5);
    take(own.filter((r) => sign(r.balanceMinor) === "zero"), 3);
    take(own.filter((r) => r.category.toLowerCase() !== "domestic"), 2);
    take(own, size);
    // File order, which is stable and readable.
    return [...chosen].sort((a, b) => a.line - b.line);
  });
}

/** A made-up Kenyan mobile number (2547...) per account, unique, and never one of `taken` (the file's real ones). */
export function assignPhones(numbers: readonly string[], taken: ReadonlySet<string> = new Set()): Map<string, string> {
  const used = new Set(taken);
  const out = new Map<string, string>();
  for (const number of [...numbers].sort()) {
    for (let attempt = 0; ; attempt += 1) {
      const phone = `2547${String(hash(`phone:${number}:${attempt}`) % 100_000_000).padStart(8, "0")}`;
      if (used.has(phone)) continue;
      used.add(phone);
      out.set(number, phone);
      break;
    }
  }
  return out;
}

const title = (text: string) => text.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
const two = (n: number) => String(n).padStart(2, "0");

export interface PlannedMeter {
  serial: string;
  dialDigits: 4 | 5;
  /** Null: left without a baseline. */
  lastReading: number | null;
}

export interface PlannedAccount {
  number: string;
  route: string;
  parent: string | null;
  customer: string;
  name: string;
  category: ReturnType<typeof mapCategory>;
  legacyStatus: string;
  status: Status;
  openedDate: string;
  openingMinor: bigint;
  latitude: string;
  longitude: string;
  meter: PlannedMeter | null;
}

export interface Plan {
  routes: { name: string; zoneCode: string; routeCode: string; dmaCode: string | null }[];
  accounts: PlannedAccount[];
  phones: Map<string, string>;
  /** The 4-dial meter whose baseline sits just under the rollover (U-305). */
  rolloverAccount: string;
  noBaselineAccounts: string[];
}

/** Where a route's cluster of service points is centred, about 2 km from the scheme's centre. */
export function routeCentre(index: number, count: number): { lat: number; lng: number } {
  const angle = (2 * Math.PI * index) / count;
  return { lat: CENTRE.lat + 0.02 * Math.sin(angle), lng: CENTRE.lng + 0.02 * Math.cos(angle) };
}

/** Everything the import writes, from the repaired rows of the whole file. */
export function buildPlan(rows: readonly RepairedRow[], size = PER_ROUTE): Plan {
  const sample = selectSample(rows, size);
  const names = [...new Set(sample.map((r) => r.route))];
  const routes = names.map((name, i) => ({ name, zoneCode: `Z-${two(i + 1)}`, routeCode: `R-${two(i + 1)}`, dmaCode: i < DMA_ROUTES ? `DMA-${two(i + 1)}` : null }));
  const families = findFamilies(rows);
  const inSample = new Set(sample.map((r) => r.number));

  const accounts: PlannedAccount[] = sample.map((row) => {
    const n = row.number;
    const status = mapStatus(row.status);
    const linked = families.get(n);
    const parent = linked && inSample.has(linked) ? linked : null;
    const centre = routeCentre(names.indexOf(row.route), names.length);
    const offset = (key: string) => between(`${key}:${n}`, -4000, 4000) / 1_000_000;
    const digits = hash(`dial:${n}`) % 12 === 0 ? 4 : 5;
    // Accounts waiting for payment were opened shortly before the cutover and have no meter yet.
    const pending = status.commercial === "pending_payment";
    const opened = new Date(pending ? Date.UTC(2026, 4, 1) : Date.UTC(2013, 0, 1));
    opened.setUTCDate(opened.getUTCDate() + between(`opened:${n}`, 0, pending ? 75 : 12 * 365));
    return {
      number: n,
      route: row.route,
      parent,
      customer: parent ?? n,
      name: row.name,
      category: mapCategory(row.category),
      legacyStatus: row.status,
      status,
      openedDate: opened.toISOString().slice(0, 10),
      openingMinor: row.balanceMinor,
      latitude: (centre.lat + offset("lat")).toFixed(6),
      longitude: (centre.lng + offset("lng")).toFixed(6),
      meter: pending ? null : { serial: `BWP-${n}`, dialDigits: digits, lastReading: between(`reading:${n}`, 100, digits === 4 ? 8000 : 60_000) },
    };
  });

  const billed = byHash(
    accounts.filter((a) => a.meter && a.status.commercial === "active" && a.status.service === "connected" && a.category === "domestic"),
    (a) => `special:${a.number}`,
  );
  if (billed.length <= NO_BASELINE_COUNT) throw new Error("Too few active connected domestic accounts in the sample");
  const rollover = billed.find((a) => a.meter!.dialDigits === 4) ?? billed[0]!;
  rollover.meter = { ...rollover.meter!, dialDigits: 4, lastReading: ROLLOVER_BASELINE };
  const bare = billed.filter((a) => a !== rollover).slice(0, NO_BASELINE_COUNT);
  for (const a of bare) a.meter!.lastReading = null;

  const phones = assignPhones(
    accounts.filter((a) => !a.parent).map((a) => a.number),
    new Set(rows.map((r) => r.phone.replace(/\.0+$/, "").replace(/\D/g, ""))),
  );
  return { routes, accounts, phones, rolloverAccount: rollover.number, noBaselineAccounts: bare.map((a) => a.number) };
}

const cell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
export const toCsv = (header: readonly string[], rows: readonly (readonly string[])[]) => `${[header, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`;

/** The tier A files of the import (Q-03). Legacy ids are the account numbers and hierarchy codes. */
export function importFiles(plan: Plan, categoryNames: Readonly<Record<PlannedAccount["category"], string>>): { name: string; text: string }[] {
  const file = (name: string, header: string, rows: string[][]) => ({ name: `${name}.csv`, text: toCsv(header.split(","), rows) });
  const route = new Map(plan.routes.map((r) => [r.name, r]));
  // Parents first, so a child never reaches the loader before its parent.
  const accounts = [...plan.accounts].sort((a, b) => Number(a.parent !== null) - Number(b.parent !== null));
  const metered = plan.accounts.filter((a) => a.meter);
  return [
    file("hierarchy", "legacy_id,kind,code,name,parent_legacy_id,area_legacy_id", [
      ["BIB", "scheme", "BIB", "Bibirioni Scheme", "", ""],
      ...plan.routes.map((r) => [r.zoneCode, "zone", r.zoneCode, `${title(r.name)} Zone`, "BIB", ""]),
      ...plan.routes.flatMap((r) => (r.dmaCode ? [[r.dmaCode, "dma", r.dmaCode, `${title(r.name)} DMA`, r.zoneCode, ""]] : [])),
      ...plan.routes.map((r) => [r.routeCode, "route", r.routeCode, r.name, "", r.zoneCode]),
    ]),
    file("categories", "legacy_id,code,name", Object.entries(categoryNames).map(([code, name]) => [code, code, name])),
    file("customers", "legacy_id,customer_type,name", accounts.filter((a) => !a.parent).map((a) => [a.customer, a.category === "institution" ? "organization" : "person", a.name])),
    file("contacts", "legacy_id,customer_legacy_id,channel,value", [...plan.phones].map(([number, phone]) => [number, number, "phone", phone])),
    file(
      "accounts",
      "legacy_id,account_number,customer_legacy_id,category_legacy_id,parent_account_legacy_id,commercial_status,service_status,service_status_reason,opened_date",
      accounts.map((a) => [a.number, a.number, a.customer, a.category, a.parent ?? "", a.status.commercial, a.status.service, a.status.service === "connected" ? "" : `Legacy status ${a.legacyStatus}`, a.openedDate]),
    ),
    file(
      "service_points",
      "legacy_id,account_legacy_id,address,scheme_legacy_id,zone_legacy_id,dma_legacy_id,route_legacy_id,connection_status,latitude,longitude",
      plan.accounts.map((a) => {
        const r = route.get(a.route)!;
        const point = a.status.service === "connected" ? "connected" : a.status.commercial === "pending_payment" ? "planned" : "disconnected";
        return [a.number, a.number, `Plot ${a.number}, ${title(a.route)}`, "BIB", r.zoneCode, r.dmaCode ?? "", r.routeCode, point, a.latitude, a.longitude];
      }),
    ),
    file("meters", "legacy_id,serial,dial_digits,status,service_point_legacy_id,installed_at", metered.map((a) => [a.number, a.meter!.serial, String(a.meter!.dialDigits), "installed", a.number, a.openedDate])),
    file(
      "last_readings",
      "legacy_id,meter_legacy_id,value,read_at",
      metered.filter((a) => a.meter!.lastReading !== null).map((a) => [a.number, a.number, String(a.meter!.lastReading), CUTOVER]),
    ),
    file(
      "opening_balances",
      "legacy_id,account_legacy_id,cutover_date,opening_balance,closing_balance",
      plan.accounts.map((a) => [a.number, a.number, CUTOVER, fromMinor(a.openingMinor), fromMinor(a.openingMinor)]),
    ),
  ];
}

/** Opening balance per route, minor units. */
export function totalsByRoute(rows: readonly { route: string; minor: bigint }[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const r of rows) out.set(r.route, (out.get(r.route) ?? 0n) + r.minor);
  return out;
}
