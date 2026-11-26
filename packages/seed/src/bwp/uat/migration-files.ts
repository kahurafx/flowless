// Made-up legacy files for the migration scenarios (U-1300 to U-1308): their own prefix, areas and account
// numbers, so nothing collides with the imported customers. Pure.
import { toCsv } from "../plan";

export interface LegacyAccount {
  suffix: string;
  opening: string;
  /** What the legacy system says the account ends on; another figure than `opening` is a variance. */
  closing: string;
}

/** `prefix` ("DEMO") starts every legacy id, code, account number and meter serial of the set. */
export function legacyFiles(prefix: string, accounts: readonly LegacyAccount[]): { name: string; text: string }[] {
  const file = (name: string, header: string, rows: string[][]) => ({ name: `${name}.csv`, text: toCsv(header.split(","), rows) });
  const id = (kind: string, a: LegacyAccount) => `${prefix}-${kind}-${a.suffix}`;
  const [scheme, zone, route] = [`${prefix}-S`, `${prefix}-Z`, `${prefix}-R`];
  return [
    file("hierarchy", "legacy_id,kind,code,name,parent_legacy_id,area_legacy_id", [
      [scheme, "scheme", scheme, `${prefix} legacy scheme`, "", ""],
      [zone, "zone", zone, `${prefix} legacy zone`, scheme, ""],
      [route, "route", route, `${prefix} legacy route`, "", zone],
    ]),
    file("customers", "legacy_id,customer_type,name", accounts.map((a) => [id("C", a), "person", `${prefix} legacy customer ${a.suffix}`])),
    file("accounts", "legacy_id,account_number,customer_legacy_id,commercial_status,service_status,opened_date", accounts.map((a) => [id("A", a), `${prefix}-${a.suffix}`, id("C", a), "active", "connected", "2020-01-15"])),
    file(
      "service_points",
      "legacy_id,account_legacy_id,address,scheme_legacy_id,zone_legacy_id,route_legacy_id,connection_status",
      accounts.map((a) => [id("SP", a), id("A", a), `Legacy plot ${a.suffix}`, scheme, zone, route, "connected"]),
    ),
    file("meters", "legacy_id,serial,dial_digits,status,service_point_legacy_id,installed_at", accounts.map((a) => [id("M", a), id("M", a), "5", "installed", id("SP", a), "2020-01-20"])),
    file("last_readings", "legacy_id,meter_legacy_id,value,read_at", accounts.map((a) => [id("R", a), id("M", a), "120", "2026-07-31"])),
    file("opening_balances", "legacy_id,account_legacy_id,cutover_date,opening_balance,closing_balance", accounts.map((a) => [id("OB", a), id("A", a), "2026-07-31", a.opening, a.closing])),
  ];
}

export interface ComparisonRow {
  account: string;
  period: string;
  units: number;
  billed: string;
  closing: string;
  invoices: number;
  payments: number;
  readings: number;
}

export function comparisonFile(prefix: string, rows: readonly ComparisonRow[]): { name: string; text: string } {
  return {
    name: "parallel_run_legacy.csv",
    text: toCsv(
      "legacy_id,account_legacy_id,period,legacy_units,legacy_billed,legacy_closing,legacy_invoice_count,legacy_payment_count,legacy_reading_count".split(","),
      rows.map((r) => [`${prefix}-${r.account}-${r.period}`, r.account, r.period, String(r.units), r.billed, r.closing, String(r.invoices), String(r.payments), String(r.readings)]),
    ),
  };
}
