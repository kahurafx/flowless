import type { Transaction } from "@flowless/db";
import { reconciliationItem, reconciliationResolution, reconciliationRun } from "@flowless/db/schema/payments";
import { PAYMENT_CHANNELS, RECONCILIATION_EXCEPTION_TYPE, todayIn, type PaymentChannel, type PaymentState, type ReconciliationKind } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionEnv } from "../../kernel/action-env";
import { defineSetting, readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { regionalSetting } from "../../kernel/regional";
import { paymentPostings, type PaymentPosting } from "../billing";
import { providerReportSources, type ProviderReportSource } from "./provider-report";
import { exceptionKey, reconcileCore, type CoreResult, type FlowlessPayment, type Item, type LedgerPosting, type ProviderRow } from "./reconcile-core";
import { eventById, moveTo } from "./store";

/*
 * Daily three-way reconciliation (P-08, NF-23, NF-24). `reconcileDay` reads one organization's
 * day from three sides: the payments Flowless recorded (its own tables), the providers' report
 * (registered sources, `provider-report.ts`) and the ledger (ONLY Billing's published
 * `paymentPostings`), asks the pure `reconcileCore` what disagrees, and writes:
 *  - a `reconciliation_run` and its append-only `reconciliation_item` rows (re-running a day adds
 *    a run; the newest is current),
 *  - one typed exception per unaccepted discrepancy, keyed `payments.recon:<day>:<item key>`
 *    (a re-run never duplicates; an exception whose discrepancy is gone resolves itself),
 *  - the `allocated > reconciled` transition for payments that agree on every side.
 * Safe to run again at any time, scheduled or by hand.
 */

export const reconciliationSettingSchema = z.object({
  /** Provider fee rule per channel: basis points of the amount plus a fixed part, in minor units. */
  feeRules: z.partialRecord(z.enum(PAYMENT_CHANNELS), z.object({ bps: z.number().int().min(0).max(10_000), fixed: z.number().int().min(0).max(1_000_000_000) })).default({}),
  /** A difference within this many minor units of the expected fee still counts as fees. */
  toleranceMinor: z.number().int().min(0).max(1_000_000_000).default(0),
  /** Move payments that agree on all sides to `reconciled` (P-08). */
  autoReconcile: z.boolean().default(true),
});
export type ReconciliationSetting = z.infer<typeof reconciliationSettingSchema>;

/** `payments.reconciliation`: the fee rule and tolerance behind the `fees` discrepancy (K-10, per organization, never per-tenant code). */
export const reconciliationSetting = defineSetting<ReconciliationSetting>({
  key: "payments.reconciliation",
  module: "payments",
  label: "Payment reconciliation",
  description: "Provider fee rules and tolerance for the daily reconciliation, and whether agreeing payments are marked reconciled.",
  schema: reconciliationSettingSchema,
  default: { feeRules: {}, toleranceMinor: 0, autoReconcile: true },
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const dayInput = z.string().regex(DAY, "A date as YYYY-MM-DD");

export const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export const keyPrefix = (day: string) => `payments.recon:${day}:`;

type EventRowSql = {
  id: string;
  channel: PaymentChannel;
  reference: string;
  amount: string;
  currency: string;
  state: PaymentState | null;
  account_id: string | null;
  dup_id: string | null;
  o_amount: string | null;
  o_currency: string | null;
};

/** The day's payments: those whose provider time falls on `day` in the organization's time zone, with their newest state. */
async function flowlessSide(tx: Transaction, day: string, timeZone: string): Promise<FlowlessPayment[]> {
  const lo = `${addDays(day, -1)}T00:00:00Z`;
  const hi = `${addDays(day, 2)}T00:00:00Z`;
  const rows = await tx.execute<EventRowSql>(sql`
    select e.id, e.channel, e.provider_reference as reference, e.amount::text as amount, e.currency,
           t.to_state as state, t.account_id, e.duplicate_of_event_id as dup_id, o.amount::text as o_amount, o.currency as o_currency
      from payments.payment_event e
      left join payments.payment_event o on o.organization_id = e.organization_id and o.id = e.duplicate_of_event_id
      left join lateral (
        select x.to_state, x.account_id from payments.payment_transition x
         where x.organization_id = e.organization_id and x.payment_event_id = e.id order by x.step desc limit 1
      ) t on true
     where e.occurred_at >= ${lo}::timestamptz and e.occurred_at < ${hi}::timestamptz
       and (e.occurred_at at time zone ${timeZone}::text)::date = ${day}::date
     order by e.occurred_at, e.id`);
  return rows.map((r) => ({
    eventId: r.id,
    channel: r.channel,
    reference: r.reference,
    amount: BigInt(r.amount),
    currency: r.currency,
    state: r.state ?? "received",
    accountId: r.account_id,
    duplicateOf: r.dup_id ? { eventId: r.dup_id, amount: BigInt(r.o_amount ?? r.amount), currency: r.o_currency ?? r.currency } : null,
  }));
}

const asLedger = (p: PaymentPosting): LedgerPosting => ({ paymentEventId: p.paymentEventId, accountId: p.accountId, amount: p.amount, currency: p.currency, reversed: p.reversed });

/** Ids among `ids` that are payment events of this organization (so a posting for one is not an orphan, only another day's). */
async function existingEvents(tx: Transaction, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.execute<{ id: string }>(sql`select id from payments.payment_event where id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`);
  return new Set(rows.map((r) => r.id));
}

export interface ReconcileSummary {
  runId: string;
  runNo: number;
  day: string;
  counts: Partial<Record<ReconciliationKind, number>>;
  totals: { providerTotal: string | null; flowlessTotal: string; ledgerTotal: string };
  reconciled: number;
  exceptionsRaised: number;
  exceptionsResolved: number;
  sources: { name: string; channels: string[] }[];
  sourceErrors: { name: string; error: string }[];
}

export interface ReconcileOptions {
  day: string;
  trigger: "schedule" | "manual";
  /** Sources to use instead of the registered ones (tests, a statement import running its own pass). */
  sources?: readonly ProviderReportSource[];
}

const sourceKey = (name: string, day: string) => `payments.recon_source:${name}:${day}`;

export async function reconcileDay(env: ActionEnv, options: ReconcileOptions): Promise<ReconcileSummary> {
  const { tx, organizationId } = env;
  const { day } = options;
  const startedAt = new Date();
  const timeZone = (await readSetting(tx, regionalSetting)).value.timeZone;
  if (day > todayIn(timeZone)) throw new TRPCError({ code: "BAD_REQUEST", message: "That day has not happened yet" });
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`payments:reconcile:${day}`}, 0))`);

  const setting = (await readSetting(tx, reconciliationSetting)).value;
  const payments = await flowlessSide(tx, day, timeZone);

  // Provider side: every registered source; a failing one is a visible exception, not a failed run.
  const covered = new Set<PaymentChannel>();
  const providerRows: ProviderRow[] = [];
  const sources: { name: string; channels: string[] }[] = [];
  const sourceErrors: { name: string; error: string }[] = [];
  for (const source of options.sources ?? providerReportSources()) {
    try {
      const report = await tx.transaction((sp) => source.report({ tx: sp, organizationId, day, timeZone }));
      await resolveByDedupeKey(tx, sourceKey(source.name, day), "The provider report is available again");
      if (!report) continue;
      sources.push({ name: source.name, channels: [...report.channels] });
      for (const c of report.channels) covered.add(c);
      providerRows.push(...report.rows.filter((r) => report.channels.includes(r.channel)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sourceErrors.push({ name: source.name, error: message });
      await raiseException(tx, organizationId, {
        type: "JOB_FAILURE",
        source: "payments",
        title: `Provider report "${source.name}" could not be read for ${day}`,
        detail: `${message} Its channels were not compared today.`,
        subject: { kind: "payment", ref: `${source.name}:${day}` },
        dedupeKey: sourceKey(source.name, day),
      });
    }
  }

  // Ledger side: Billing's published read only.
  const ledgerAvailable = (await loadEntitlements(tx)).includes("billing");
  let postings: LedgerPosting[] = [];
  const elsewhere = new Set<string>();
  if (ledgerAvailable) {
    const originals = payments.filter((p) => !p.duplicateOf).map((p) => p.eventId);
    const found = await paymentPostings(tx, { effectiveOn: day, paymentEventIds: originals });
    postings = found.map(asLedger);
    const strangers = postings.map((p) => p.paymentEventId).filter((id) => !originals.includes(id));
    for (const id of await existingEvents(tx, strangers)) elsewhere.add(id);
  }

  const accepted = new Set(
    (await tx.select({ key: reconciliationResolution.itemKey }).from(reconciliationResolution).where(eq(reconciliationResolution.day, day))).map((r) => r.key),
  );
  const feeRules = Object.fromEntries(Object.entries(setting.feeRules)) as CoreInput["feeRules"];
  const core: CoreResult = reconcileCore({ payments, providerRows, covered, ledgerAvailable, postings, elsewhere, feeRules, tolerance: BigInt(setting.toleranceMinor), accepted });

  // The run and its items, written whole.
  const [last] = await tx.select({ n: sql<number>`coalesce(max(${reconciliationRun.runNo}), 0)::int` }).from(reconciliationRun).where(eq(reconciliationRun.day, day));
  const runNo = (last?.n ?? 0) + 1;
  const counts: Partial<Record<ReconciliationKind, number>> = {};
  for (const i of core.items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;

  // Exceptions: raise what is new, resolve what cleared.
  const wanted = new Map(core.items.filter((i) => i.raise).map((i) => [exceptionKey(day, i.key), i]));
  const open = await openDedupeKeys(tx, keyPrefix(day));
  let raised = 0;
  for (const [key, item] of wanted) {
    if (open.has(key)) continue;
    await raiseException(tx, organizationId, {
      type: RECONCILIATION_EXCEPTION_TYPE[item.kind as keyof typeof RECONCILIATION_EXCEPTION_TYPE],
      source: "payments",
      title: titleOf(item, day),
      detail: detailOf(item),
      subject: { kind: "payment", ref: item.reference ?? item.paymentEventId ?? item.key },
      ownerUserId: env.actor.userId,
      dedupeKey: key,
    });
    raised += 1;
  }
  let resolved = 0;
  for (const key of open) {
    if (wanted.has(key)) continue;
    await resolveByDedupeKey(tx, key, `Cleared on the reconciliation re-run of ${day}`);
    resolved += 1;
  }

  // Three-way agreement: allocated > reconciled.
  let reconciled = 0;
  if (setting.autoReconcile) {
    for (const id of core.reconcilable) {
      const event = await eventById(tx, id);
      const fresh = payments.find((p) => p.eventId === id);
      if (!event || fresh?.state !== "allocated") continue;
      await tx.transaction((sp) => moveTo({ ...env, tx: sp }, event, "reconciled", { reason: `Agrees with the provider and the ledger (${day})`, detail: { day, runNo } }));
      reconciled += 1;
    }
  }

  const summary: ReconcileSummary = {
    runId: "",
    runNo,
    day,
    counts,
    totals: { providerTotal: core.providerTotal?.toString() ?? null, flowlessTotal: core.flowlessTotal.toString(), ledgerTotal: core.ledgerTotal.toString() },
    reconciled,
    exceptionsRaised: raised,
    exceptionsResolved: resolved,
    sources,
    sourceErrors,
  };
  const [run] = await tx
    .insert(reconciliationRun)
    .values({
      organizationId,
      day,
      runNo,
      trigger: options.trigger,
      actorUserId: env.actor.userId,
      timeZone,
      providerSources: sources,
      providerTotal: core.providerTotal,
      flowlessTotal: core.flowlessTotal,
      ledgerTotal: core.ledgerTotal,
      summary: { ...summary, runId: undefined },
      startedAt,
    })
    .returning({ id: reconciliationRun.id });
  summary.runId = run!.id;
  for (let i = 0; i < core.items.length; i += 500) {
    await tx.insert(reconciliationItem).values(
      core.items.slice(i, i + 500).map((item) => ({
        organizationId,
        runId: run!.id,
        day,
        key: item.key,
        kind: item.kind,
        channel: item.channel,
        providerReference: item.reference,
        paymentEventId: item.paymentEventId,
        providerAmount: item.providerAmount,
        flowlessAmount: item.flowlessAmount,
        ledgerAmount: item.ledgerAmount,
        difference: item.difference,
        accepted: item.accepted,
        detail: { ...item.detail, raise: item.raise },
      })),
    );
  }
  await env.audit({ action: "payments.reconciliation_run", subjectType: "reconciliation", subjectId: run!.id, after: { day, runNo, counts, reconciled, exceptionsRaised: raised, exceptionsResolved: resolved } });
  return summary;
}

type CoreInput = Parameters<typeof reconcileCore>[0];

const money = (n: bigint | null) => (n === null ? "-" : n.toString());
function titleOf(i: Item, day: string): string {
  const what = i.reference ?? i.paymentEventId ?? "";
  const label: Record<string, string> = {
    missed_callback: `Provider reports payment ${what} that Flowless never received`,
    missing_at_provider: `Payment ${what} is in Flowless but not in the provider's report`,
    amount_mismatch: `Payment ${what} differs from the provider's amount`,
    duplicate: `Payment ${what} was reported or recorded twice`,
    fees: `Payment ${what} differs from the provider's amount by provider fees`,
    ledger_missing: `Payment ${what} is allocated but has no ledger posting`,
    ledger_orphan: `A ledger payment posting has no payment in Flowless`,
    ledger_mismatch: `Payment ${what} and its ledger posting disagree`,
  };
  return `${label[i.kind] ?? i.kind} (${day})`;
}
function detailOf(i: Item): string {
  return `Provider ${money(i.providerAmount)}, Flowless ${money(i.flowlessAmount)}, ledger ${money(i.ledgerAmount)} (minor units); difference ${i.difference}. ${JSON.stringify(i.detail)}`;
}
