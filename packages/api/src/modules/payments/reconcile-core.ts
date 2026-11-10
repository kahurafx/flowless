import { MANUAL_RECEIPT_CHANNELS, RECONCILIATION_ACCEPTABLE_KINDS, type PaymentChannel, type PaymentState, type ReconciliationKind } from "@flowless/shared-types";

/*
 * The pure heart of the daily three-way reconciliation (P-08, NF-23): given what Flowless
 * recorded for a day, what the providers reported and what the ledger posted, say what agrees
 * and what does not. No I/O, money is bigint minor units, nothing is rounded except a fee rule's
 * percentage, once. Totals tie to the items by construction (see the property tests):
 *   provider total - Flowless total (covered channels) = sum of the provider items' differences
 *   ledger total   - expected ledger total             = sum of the ledger items' differences
 */

/** The states in which money really arrived; the others (a push not completed, a repeat) are not compared with the provider. */
export const MONEY_STATES: readonly PaymentState[] = ["received", "matched", "unmatched", "allocated", "reconciled", "reversed"];
/** The states in which the ledger must hold a live posting. */
export const POSTED_STATES: readonly PaymentState[] = ["allocated", "reconciled"];

const isManual = (channel: PaymentChannel) => (MANUAL_RECEIPT_CHANNELS as readonly string[]).includes(channel);

export interface FlowlessPayment {
  eventId: string;
  channel: PaymentChannel;
  reference: string;
  amount: bigint;
  currency: string;
  state: PaymentState;
  accountId: string | null;
  /** Set on a repeat of a reference: the original it repeats, and the original's amount and currency. */
  duplicateOf: { eventId: string; amount: bigint; currency: string } | null;
}

export interface ProviderRow {
  channel: PaymentChannel;
  reference: string;
  amount: bigint;
  currency: string;
  /** The provider's own fee for this payment when its report states one. */
  fee?: bigint | null | undefined;
}

export interface LedgerPosting {
  paymentEventId: string;
  accountId: string;
  amount: bigint;
  currency: string;
  reversed: boolean;
}

export interface FeeRule {
  /** Basis points of the amount (150 = 1.5%). */
  bps: number;
  /** Fixed part in minor units. */
  fixed: number;
}

export interface CoreInput {
  payments: readonly FlowlessPayment[];
  /** Provider rows of the channels in `covered` only. */
  providerRows: readonly ProviderRow[];
  /** Channels a provider report covered completely for the day. */
  covered: ReadonlySet<PaymentChannel>;
  /** False when Billing is not licensed: the ledger side is not read. */
  ledgerAvailable: boolean;
  /** Postings of the day's payments (by id) and the postings dated that day. */
  postings: readonly LedgerPosting[];
  /** Postings whose event is not one of the day's payments: true when the event exists on another day (not this day's business). */
  elsewhere: ReadonlySet<string>;
  feeRules: Readonly<Partial<Record<PaymentChannel, FeeRule>>>;
  /** Largest unexplained fee difference still called fees. */
  tolerance: bigint;
  /** Item keys staff accepted for this day. */
  accepted: ReadonlySet<string>;
}

export interface Item {
  key: string;
  kind: ReconciliationKind;
  channel: PaymentChannel | null;
  reference: string | null;
  paymentEventId: string | null;
  providerAmount: bigint | null;
  flowlessAmount: bigint | null;
  ledgerAmount: bigint | null;
  difference: bigint;
  accepted: boolean;
  /** Raises an exception (a problem nobody accepted). */
  raise: boolean;
  detail: Record<string, unknown>;
}

export interface CoreResult {
  items: Item[];
  /** Allocated payments that agree on all three sides (or are accepted, or have no provider side): ready to move to `reconciled`. */
  reconcilable: string[];
  providerTotal: bigint | null;
  /** Originals in money states, all channels. */
  flowlessTotal: bigint;
  /** Originals in money states, covered channels only (what the provider total ties to). */
  coveredFlowlessTotal: bigint;
  ledgerTotal: bigint;
  expectedLedgerTotal: bigint;
}

/** Percentage rounded half up once, plus the fixed part. */
export function feeOf(amount: bigint, rule: FeeRule): bigint {
  return (amount * BigInt(rule.bps) + 5000n) / 10000n + BigInt(rule.fixed);
}

const abs = (n: bigint) => (n < 0n ? -n : n);

export function reconcileCore(input: CoreInput): CoreResult {
  const items: Item[] = [];
  const add = (item: Omit<Item, "accepted" | "raise"> & { raise?: boolean }) => {
    const accepted = input.accepted.has(item.key);
    const wants = item.raise ?? !["matched", "unverified"].includes(item.kind);
    items.push({ ...item, accepted, raise: wants && !accepted });
  };

  const originals = input.payments.filter((p) => !p.duplicateOf);
  const money = originals.filter((p) => MONEY_STATES.includes(p.state));
  const byRef = new Map(money.map((p) => [`${p.channel}:${p.reference}`, p]));
  const flowlessTotal = money.reduce((s, p) => s + p.amount, 0n);
  const coveredFlowlessTotal = money.filter((p) => input.covered.has(p.channel) && !isManual(p.channel)).reduce((s, p) => s + p.amount, 0n);

  // ---- provider side ----
  const rows = input.providerRows.filter((r) => input.covered.has(r.channel) && !isManual(r.channel));
  const providerTotal = input.covered.size === 0 ? null : rows.reduce((s, r) => s + r.amount, 0n);
  const groups = new Map<string, ProviderRow[]>();
  for (const r of rows) groups.set(`${r.channel}:${r.reference}`, [...(groups.get(`${r.channel}:${r.reference}`) ?? []), r]);
  /** Per payment: did the provider side agree? */
  const providerAgrees = new Set<string>();

  for (const [ref, group] of groups) {
    const first = group[0]!;
    const own = byRef.get(ref);
    if (group.length > 1) {
      const extra = group.slice(1).reduce((s, r) => s + r.amount, 0n);
      add({
        key: `duplicate:${first.channel}:${first.reference}:provider`,
        kind: "duplicate",
        channel: first.channel,
        reference: first.reference,
        paymentEventId: own?.eventId ?? null,
        providerAmount: extra,
        flowlessAmount: null,
        ledgerAmount: null,
        difference: extra,
        detail: { source: "provider", reportedTimes: group.length },
      });
    }
    if (!own) {
      add({ key: `missed_callback:${ref}`, kind: "missed_callback", channel: first.channel, reference: first.reference, paymentEventId: null, providerAmount: first.amount, flowlessAmount: null, ledgerAmount: null, difference: first.amount, detail: { currency: first.currency } });
      continue;
    }
    const diff = first.amount - own.amount;
    if (diff === 0n && first.currency === own.currency) {
      providerAgrees.add(own.eventId);
      continue;
    }
    const rule = input.feeRules[own.channel];
    const expectedFee = first.fee ?? (rule ? feeOf(own.amount, rule) : null);
    const feeGap = own.amount - first.amount; // what the provider kept back
    const explained = first.currency === own.currency && expectedFee !== null && feeGap >= 0n && abs(feeGap - expectedFee) <= input.tolerance;
    add({
      key: `${explained ? "fees" : "amount_mismatch"}:${ref}`,
      kind: explained ? "fees" : "amount_mismatch",
      channel: own.channel,
      reference: own.reference,
      paymentEventId: own.eventId,
      providerAmount: first.amount,
      flowlessAmount: own.amount,
      ledgerAmount: null,
      difference: diff,
      detail: { providerCurrency: first.currency, flowlessCurrency: own.currency, ...(expectedFee !== null ? { expectedFee: expectedFee.toString() } : {}) },
    });
  }

  for (const p of money) {
    if (isManual(p.channel) || !input.covered.has(p.channel) || groups.has(`${p.channel}:${p.reference}`)) continue;
    add({ key: `missing_at_provider:${p.channel}:${p.reference}`, kind: "missing_at_provider", channel: p.channel, reference: p.reference, paymentEventId: p.eventId, providerAmount: null, flowlessAmount: p.amount, ledgerAmount: null, difference: -p.amount, detail: { state: p.state } });
  }

  // Repeats Flowless recorded: always an item; an exception only when the repeat differs from the original.
  for (const p of input.payments.filter((x) => x.duplicateOf)) {
    const o = p.duplicateOf!;
    const same = o.amount === p.amount && o.currency === p.currency;
    add({
      key: `duplicate:${p.channel}:${p.reference}:${p.eventId}`,
      kind: "duplicate",
      channel: p.channel,
      reference: p.reference,
      paymentEventId: p.eventId,
      providerAmount: null,
      flowlessAmount: p.amount,
      ledgerAmount: null,
      difference: 0n,
      raise: !same,
      detail: { source: "flowless", originalEventId: o.eventId, sameDetails: same, originalAmount: o.amount.toString() },
    });
  }

  // ---- ledger side ----
  let ledgerTotal = 0n;
  let expectedLedgerTotal = 0n;
  const ledgerBad = new Set<string>();
  if (input.ledgerAvailable) {
    const postings = new Map(input.postings.map((p) => [p.paymentEventId, p]));
    for (const p of originals) {
      const expected = POSTED_STATES.includes(p.state) ? p.amount : 0n;
      expectedLedgerTotal += expected;
      const posting = postings.get(p.eventId);
      const net = posting && !posting.reversed ? posting.amount : 0n;
      ledgerTotal += net;
      const base = { channel: p.channel, reference: p.reference, paymentEventId: p.eventId, providerAmount: null, flowlessAmount: expected, ledgerAmount: posting ? net : null };
      if (!posting) {
        if (expected > 0n) {
          add({ ...base, key: `ledger_missing:${p.eventId}`, kind: "ledger_missing", difference: -expected, detail: { state: p.state } });
          ledgerBad.add(p.eventId);
        }
        continue;
      }
      const problems: string[] = [];
      if (net !== expected) problems.push(posting.reversed ? "posting is reversed" : expected === 0n ? `payment is ${p.state} but a live posting exists` : "amounts differ");
      if (p.accountId && posting.accountId !== p.accountId) problems.push("account differs");
      if (posting.currency !== p.currency) problems.push("currency differs");
      if (problems.length) {
        add({ ...base, key: `ledger_mismatch:${p.eventId}`, kind: "ledger_mismatch", difference: net - expected, detail: { state: p.state, problems, postingAccountId: posting.accountId, paymentAccountId: p.accountId } });
        ledgerBad.add(p.eventId);
      }
    }
    const known = new Set(originals.map((p) => p.eventId));
    for (const posting of input.postings) {
      if (known.has(posting.paymentEventId) || input.elsewhere.has(posting.paymentEventId)) continue;
      const net = posting.reversed ? 0n : posting.amount;
      if (net === 0n) continue; // reversed with no payment: nets to nothing, nothing to chase
      ledgerTotal += net;
      add({ key: `ledger_orphan:${posting.paymentEventId}`, kind: "ledger_orphan", channel: null, reference: null, paymentEventId: posting.paymentEventId, providerAmount: null, flowlessAmount: null, ledgerAmount: net, difference: net, detail: { postingAccountId: posting.accountId } });
    }
  }

  // ---- three-way agreement ----
  const problemEvents = new Set(items.filter((i) => i.paymentEventId && i.raise && i.kind !== "duplicate").map((i) => i.paymentEventId!));
  const reconcilable: string[] = [];
  for (const p of originals) {
    if (!POSTED_STATES.includes(p.state)) continue;
    const manual = isManual(p.channel);
    const covered = !manual && input.covered.has(p.channel);
    const accepted = items.some((i) => i.paymentEventId === p.eventId && i.accepted && i.kind !== "duplicate");
    const providerOk = manual || (covered && (providerAgrees.has(p.eventId) || accepted));
    const clean = !problemEvents.has(p.eventId) && !ledgerBad.has(p.eventId) && input.ledgerAvailable;
    if (providerOk && clean) reconcilable.push(p.eventId);
    if (clean) {
      const posting = input.postings.find((x) => x.paymentEventId === p.eventId);
      const row = rows.find((r) => r.channel === p.channel && r.reference === p.reference);
      add({
        key: `${providerOk ? "matched" : "unverified"}:${p.eventId}`,
        kind: providerOk ? "matched" : "unverified",
        channel: p.channel,
        reference: p.reference,
        paymentEventId: p.eventId,
        providerAmount: row?.amount ?? null,
        flowlessAmount: p.amount,
        ledgerAmount: posting && !posting.reversed ? posting.amount : null,
        difference: 0n,
        detail: { providerSide: manual ? "not_applicable" : covered ? "agrees" : "not_reported" },
      });
    }
  }

  return { items, reconcilable, providerTotal, flowlessTotal, coveredFlowlessTotal, ledgerTotal, expectedLedgerTotal };
}

export const isAcceptable = (kind: ReconciliationKind) => (RECONCILIATION_ACCEPTABLE_KINDS as readonly string[]).includes(kind);

/** The exception key of an item for a day: stable across re-runs, so a re-run never duplicates. */
export const exceptionKey = (day: string, itemKey: string) => `payments.recon:${day}:${itemKey}`;
