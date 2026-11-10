import type { Transaction } from "@flowless/db";
import type { PaymentChannel } from "@flowless/shared-types";
import type { ProviderRow } from "./reconcile-core";

/*
 * What the providers say happened on a day (P-08): the provider side of the three-way
 * reconciliation, behind one interface so the daily job does not care where it comes from.
 * P6-5's statement import and polling feed it by registering a source (rows from an imported
 * statement or a provider's settlement report). A source reports the channels it covers
 * COMPLETELY for the day: a payment on a covered channel that is absent from `rows` is
 * `missing_at_provider`, and a row with no Flowless payment is a `missed_callback`. A channel
 * no source covers is simply not compared (its payments stay `allocated`, shown `unverified`).
 * A source runs inside the organization's transaction; it must not call out over the network
 * from there for long, so real sources read what polling or import already stored.
 */

export interface ProviderReportContext {
  tx: Transaction;
  organizationId: string;
  /** YYYY-MM-DD in the organization's time zone. */
  day: string;
  timeZone: string;
}

export interface ProviderReport {
  /** Channels this report covers completely for the day. */
  channels: readonly PaymentChannel[];
  rows: readonly ProviderRow[];
}

export interface ProviderReportSource {
  /** Unique, for the run's record. */
  readonly name: string;
  /** Null when there is nothing for this organization (not licensed, no credentials, no statement yet). */
  report(context: ProviderReportContext): Promise<ProviderReport | null>;
}

const sources: ProviderReportSource[] = [];

export function registerProviderReportSource(source: ProviderReportSource): void {
  if (sources.some((s) => s.name === source.name)) throw new Error(`Provider report source "${source.name}" is registered twice`);
  sources.push(source);
}

export const providerReportSources = (): readonly ProviderReportSource[] => sources;

/** For tests: replaces every source and returns a function that puts the old ones back. */
export function setProviderReportSources(next: readonly ProviderReportSource[]): () => void {
  const previous = [...sources];
  sources.splice(0, sources.length, ...next);
  return () => sources.splice(0, sources.length, ...previous);
}
