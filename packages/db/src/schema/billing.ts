import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { CHARGE_TYPES } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Billing module's sub-ledger and documents (B-10, B-11, B-14, B-17, B-18, T-04, NF-22,
 * requirements section 5): an append-only double-entry customer ledger and the frozen
 * documents (invoices, credit notes, debit notes, reversals) it posts.
 *
 * - Money is `bigint` minor units with an explicit `currency`; nothing here is a float.
 * - Every table is insert-only for the app role (no UPDATE, DELETE or TRUNCATE); a correction
 *   is a reversal, a credit note, a debit note or a re-bill (a replacement that names the
 *   document it replaces). Balances, running totals and previous readings are never stored;
 *   they are derived by queries in the module.
 * - A ledger transaction is sealed: it declares its `entry_count` and currency, and a
 *   deferred constraint trigger refuses a commit in which its entries are not exactly that
 *   many, not all in that currency, or debits differ from credits. A document likewise
 *   declares `line_count` and a `total`, and its lines must sum to it (I-4).
 * - References to other modules (`account_id`, `service_point_id`, `category_id`,
 *   `charge_item_id`, `invoice_type_id`, `tariff_version_id`, `charge_item_amount_id`, scheme,
 *   zone) are opaque ids with no foreign key: modules never read each other's tables, and
 *   history must survive a deactivated category or moved service point. The dimensions are
 *   a snapshot taken at posting.
 * - Document numbers come from Tariffs' `allocateInvoiceNumber` (opaque `invoice_type_id`,
 *   `number`, `number_sequence`).
 */
export const billing = pgSchema("billing");

export const DOCUMENT_KINDS = ["invoice", "credit_note", "debit_note", "reversal"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** `consumption` is usage priced from a tariff version; `true_up` is the visible estimate credit (B-10). */
export const DOCUMENT_LINE_TYPES = ["consumption", "true_up", "standing", "charge", "fee", "penalty", "deposit", "adjustment", "transfer"] as const;
export type DocumentLineType = (typeof DOCUMENT_LINE_TYPES)[number];

/** Entry types of requirements section 5, plus `reversal` for the mirror of an earlier transaction. */
export const LEDGER_ENTRY_TYPES = ["charge", "payment", "adjustment", "credit", "deposit", "write_off", "transfer", "reversal", "opening_balance", "legacy_variance"] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

/** The sub-ledger's accounts; `receivable` is the customer's balance (debit = owes). */
export const LEDGER_ACCOUNTS = ["receivable", "revenue", "deposit_liability", "customer_credit", "cash_clearing", "write_off_expense", "transfer_clearing", "suspense", "opening_clearing"] as const;
export type LedgerAccount = (typeof LEDGER_ACCOUNTS)[number];

export const LEDGER_SIDES = ["debit", "credit"] as const;
export type LedgerSide = (typeof LEDGER_SIDES)[number];

/** `migration` rows are history written by the importer (Q-05); they carry their original dates. */
export const BILLING_SOURCES = ["live", "migration"] as const;
export type BillingSource = (typeof BILLING_SOURCES)[number];

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const money = (name: string) => bigint(name, { mode: "bigint" });
const currency = () => text("currency").notNull();
const currencyCheck = (name: string, column: AnyPgColumn) => check(name, sql`${column} ~ '^[A-Z]{3}$'`);

/* ---------- documents (B-10, B-11, B-14, T-04) ---------- */

/**
 * A frozen billing document. The total is signed by its effect on what the customer owes:
 * an invoice or debit note is zero or more, a credit note zero or less, a reversal the
 * opposite of the document it reverses. `idempotency_key` makes a retried issue return the
 * earlier document (NF-22).
 */
export const document = billing.table(
  "document",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: DOCUMENT_KINDS }).notNull(),
    /** Opaque Tariffs invoice type, number and sequence from `allocateInvoiceNumber`. */
    invoiceTypeId: uuid("invoice_type_id").notNull(),
    number: text("number").notNull(),
    numberSequence: bigint("number_sequence", { mode: "number" }).notNull(),
    /** Opaque Accounts ids. */
    accountId: uuid("account_id").notNull(),
    customerId: uuid("customer_id"),
    currency: currency(),
    total: money("total").notNull(),
    /** Lines the document must end up with; checked at commit, so no line can be added later. */
    lineCount: integer("line_count").notNull(),
    issuedOn: date("issued_on", { mode: "string" }).notNull(),
    dueOn: date("due_on", { mode: "string" }),
    periodFrom: date("period_from", { mode: "string" }),
    periodTo: date("period_to", { mode: "string" }),
    /** A credit or debit note cites the document it corrects (B-14); optional for a stand-alone credit. */
    relatedDocumentId: uuid("related_document_id"),
    /** A reversal (void) names the one document it reverses, once. */
    reversesDocumentId: uuid("reverses_document_id"),
    /** A re-bill replacement names the voided document it replaces (B-11, a linked pair). */
    replacesDocumentId: uuid("replaces_document_id"),
    /** Opaque billing run or cycle, when issued by one. */
    runId: uuid("run_id"),
    source: text("source", { enum: BILLING_SOURCES }).notNull().default("live"),
    /** The final bill of a disconnection (B-12, C-11): Accounts' termination check looks for a live one. Set at insert, never changed. */
    finalBill: boolean("final_bill").notNull().default(false),
    idempotencyKey: text("idempotency_key").notNull(),
    note: text("note"),
    createdAt: createdAt(),
    createdByUserId: uuid("created_by_user_id"),
  },
  (t) => [
    unique("document_organization_id_id_unique").on(t.organizationId, t.id),
    unique("document_organization_id_id_currency_unique").on(t.organizationId, t.id, t.currency),
    unique("document_number_unique").on(t.organizationId, t.number),
    unique("document_sequence_unique").on(t.organizationId, t.invoiceTypeId, t.numberSequence),
    unique("document_idempotency_unique").on(t.organizationId, t.idempotencyKey),
    uniqueIndex("document_reverses_unique").on(t.organizationId, t.reversesDocumentId).where(sql`${t.reversesDocumentId} is not null`),
    uniqueIndex("document_replaces_unique").on(t.organizationId, t.replacesDocumentId).where(sql`${t.replacesDocumentId} is not null`),
    foreignKey({ name: "document_related_fk", columns: [t.organizationId, t.relatedDocumentId], foreignColumns: [t.organizationId, t.id] }),
    foreignKey({ name: "document_reverses_fk", columns: [t.organizationId, t.reversesDocumentId], foreignColumns: [t.organizationId, t.id] }),
    foreignKey({ name: "document_replaces_fk", columns: [t.organizationId, t.replacesDocumentId], foreignColumns: [t.organizationId, t.id] }),
    index("document_account_idx").on(t.organizationId, t.accountId, t.issuedOn),
    index("document_run_idx").on(t.organizationId, t.runId).where(sql`${t.runId} is not null`),
    check("document_kind_valid", oneOf(t.kind, DOCUMENT_KINDS)),
    check("document_source_valid", oneOf(t.source, BILLING_SOURCES)),
    currencyCheck("document_currency_valid", t.currency),
    check("document_number_present", sql`length(btrim(${t.number})) > 0 and ${t.numberSequence} >= 0`),
    check("document_line_count_positive", sql`${t.lineCount} >= 1`),
    check(
      "document_total_sign",
      sql`coalesce(case ${t.kind} when 'invoice' then ${t.total} >= 0 when 'debit_note' then ${t.total} >= 0 when 'credit_note' then ${t.total} <= 0 else true end, false)`,
    ),
    check("document_period", sql`(${t.periodFrom} is null) = (${t.periodTo} is null) and coalesce(${t.periodTo} >= ${t.periodFrom}, true)`),
    check("document_due_after_issue", sql`${t.dueOn} is null or ${t.dueOn} >= ${t.issuedOn}`),
    check("document_reversal_links", sql`coalesce((${t.kind} = 'reversal') = (${t.reversesDocumentId} is not null), false)`),
    check("document_related_kinds", sql`${t.relatedDocumentId} is null or ${t.kind} in ('credit_note', 'debit_note')`),
    check("document_final_kind", sql`not ${t.finalBill} or ${t.kind} in ('invoice', 'credit_note')`),
    check("document_replaces_invoice", sql`${t.replacesDocumentId} is null or ${t.kind} = 'invoice'`),
    check("document_no_self_link", sql`${t.relatedDocumentId} is distinct from ${t.id} and ${t.reversesDocumentId} is distinct from ${t.id} and ${t.replacesDocumentId} is distinct from ${t.id}`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * One line of a document. `amount` is signed (a true-up line is negative). Tariff-priced
 * lines cite the tariff version used (T-04) and catalog lines the charge amount version
 * charged, both opaque; `service_from` and `service_to` say which days the line covers
 * (B-14). `calculation` is the attached working for office users (B-13).
 */
export const documentLine = billing.table(
  "document_line",
  {
    organizationId: organizationId(),
    documentId: uuid("document_id").notNull(),
    position: integer("position").notNull(),
    lineType: text("line_type", { enum: DOCUMENT_LINE_TYPES }).notNull(),
    description: text("description").notNull(),
    /** Units (for example cubic metres) or months; null for lines that are not quantities. */
    quantity: numeric("quantity", { precision: 20, scale: 6 }),
    unitRate: money("unit_rate"),
    amount: money("amount").notNull(),
    serviceFrom: date("service_from", { mode: "string" }),
    serviceTo: date("service_to", { mode: "string" }),
    tariffVersionId: uuid("tariff_version_id"),
    chargeItemId: uuid("charge_item_id"),
    chargeItemAmountId: uuid("charge_item_amount_id"),
    chargeType: text("charge_type", { enum: CHARGE_TYPES }),
    calculation: jsonb("calculation"),
    /** A line of an imported legacy invoice (Q-05): the tariff or charge amount it was priced with may not exist here, so the citation checks do not apply. */
    legacy: boolean("legacy").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "document_line_pk", columns: [t.organizationId, t.documentId, t.position] }),
    foreignKey({ name: "document_line_document_fk", columns: [t.organizationId, t.documentId], foreignColumns: [document.organizationId, document.id] }),
    check("document_line_type_valid", oneOf(t.lineType, DOCUMENT_LINE_TYPES)),
    check("document_line_position", sql`${t.position} >= 0`),
    check("document_line_description_present", sql`length(btrim(${t.description})) > 0`),
    check("document_line_service_span", sql`(${t.serviceFrom} is null) = (${t.serviceTo} is null) and coalesce(${t.serviceTo} >= ${t.serviceFrom}, true)`),
    // T-04: a tariff-priced line stores the version it was priced with; a catalog line the amount version.
    check("document_line_cites_tariff_version", sql`${t.legacy} or coalesce(${t.lineType} not in ('consumption', 'true_up') or ${t.tariffVersionId} is not null, false)`),
    check("document_line_cites_charge_amount", sql`${t.legacy} or coalesce(${t.lineType} not in ('standing', 'charge', 'fee', 'penalty', 'deposit') or ${t.chargeItemAmountId} is not null, false)`),
    check("document_line_rate_nonnegative", sql`${t.unitRate} is null or ${t.unitRate} >= 0`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- sub-ledger (NF-22, section 5) ---------- */

/**
 * The header of one balanced posting. `entry_count` and `currency` seal it: the deferred
 * trigger `billing.check_transaction_balanced` requires exactly that many entries, all in
 * that currency, with debits equal to credits. `reverses_transaction_id` makes a reversal
 * the mirror of one earlier transaction (at most once). `idempotency_key` makes a retried
 * post return the earlier transaction.
 */
export const ledgerTransaction = billing.table(
  "ledger_transaction",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    entryType: text("entry_type", { enum: LEDGER_ENTRY_TYPES }).notNull(),
    currency: currency(),
    entryCount: integer("entry_count").notNull(),
    /** The date the posting counts for (period placement); `posted_at` is when it was written. */
    effectiveOn: date("effective_on", { mode: "string" }).notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
    documentId: uuid("document_id"),
    /** Opaque id of what caused the posting outside Billing (a payment, a write-off approval). */
    sourceRef: text("source_ref"),
    reversesTransactionId: uuid("reverses_transaction_id"),
    source: text("source", { enum: BILLING_SOURCES }).notNull().default("live"),
    idempotencyKey: text("idempotency_key").notNull(),
    description: text("description"),
    createdByUserId: uuid("created_by_user_id"),
  },
  (t) => [
    unique("ledger_transaction_organization_id_id_unique").on(t.organizationId, t.id),
    unique("ledger_transaction_id_currency_unique").on(t.organizationId, t.id, t.currency),
    unique("ledger_transaction_idempotency_unique").on(t.organizationId, t.idempotencyKey),
    uniqueIndex("ledger_transaction_reverses_unique").on(t.organizationId, t.reversesTransactionId).where(sql`${t.reversesTransactionId} is not null`),
    foreignKey({ name: "ledger_transaction_reverses_fk", columns: [t.organizationId, t.reversesTransactionId], foreignColumns: [t.organizationId, t.id] }),
    // The document and the transaction posting it share a currency.
    foreignKey({ name: "ledger_transaction_document_fk", columns: [t.organizationId, t.documentId, t.currency], foreignColumns: [document.organizationId, document.id, document.currency] }),
    index("ledger_transaction_document_idx").on(t.organizationId, t.documentId).where(sql`${t.documentId} is not null`),
    index("ledger_transaction_effective_idx").on(t.organizationId, t.effectiveOn),
    check("ledger_transaction_type_valid", oneOf(t.entryType, LEDGER_ENTRY_TYPES)),
    check("ledger_transaction_source_valid", oneOf(t.source, BILLING_SOURCES)),
    currencyCheck("ledger_transaction_currency_valid", t.currency),
    check("ledger_transaction_entry_count", sql`${t.entryCount} >= 2`),
    check("ledger_transaction_reversal_link", sql`coalesce((${t.entryType} = 'reversal') = (${t.reversesTransactionId} is not null), false)`),
    check("ledger_transaction_no_self_reversal", sql`${t.reversesTransactionId} is distinct from ${t.id}`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * One side of a posting: a positive `amount` on the `debit` or `credit` side of a ledger
 * account. The receivable's balance is debits minus credits, derived by queries. The
 * dimensions (account, service point, scheme, zone, category, charge item and type,
 * invoice type, payment channel, service period) are a snapshot of the posting time.
 */
export const ledgerEntry = billing.table(
  "ledger_entry",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    transactionId: uuid("transaction_id").notNull(),
    lineNo: integer("line_no").notNull(),
    currency: currency(),
    side: text("side", { enum: LEDGER_SIDES }).notNull(),
    amount: money("amount").notNull(),
    ledgerAccount: text("ledger_account", { enum: LEDGER_ACCOUNTS }).notNull(),
    /** Dimensions. `account_id` is required: this is the customer sub-ledger. */
    accountId: uuid("account_id").notNull(),
    servicePointId: uuid("service_point_id"),
    schemeId: uuid("scheme_id"),
    zoneId: uuid("zone_id"),
    categoryId: uuid("category_id"),
    chargeItemId: uuid("charge_item_id"),
    chargeType: text("charge_type", { enum: CHARGE_TYPES }),
    invoiceTypeId: uuid("invoice_type_id"),
    paymentChannel: text("payment_channel"),
    serviceFrom: date("service_from", { mode: "string" }),
    serviceTo: date("service_to", { mode: "string" }),
    tariffVersionId: uuid("tariff_version_id"),
    chargeItemAmountId: uuid("charge_item_amount_id"),
    /** The document line this entry posts, when it posts one. */
    documentId: uuid("document_id"),
    documentLinePosition: integer("document_line_position"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("ledger_entry_line_unique").on(t.organizationId, t.transactionId, t.lineNo),
    foreignKey({ name: "ledger_entry_transaction_fk", columns: [t.organizationId, t.transactionId, t.currency], foreignColumns: [ledgerTransaction.organizationId, ledgerTransaction.id, ledgerTransaction.currency] }),
    foreignKey({ name: "ledger_entry_document_line_fk", columns: [t.organizationId, t.documentId, t.documentLinePosition], foreignColumns: [documentLine.organizationId, documentLine.documentId, documentLine.position] }),
    index("ledger_entry_account_idx").on(t.organizationId, t.accountId, t.ledgerAccount),
    index("ledger_entry_service_point_idx").on(t.organizationId, t.servicePointId).where(sql`${t.servicePointId} is not null`),
    index("ledger_entry_dimensions_idx").on(t.organizationId, t.schemeId, t.zoneId, t.categoryId),
    index("ledger_entry_service_idx").on(t.organizationId, t.serviceFrom, t.serviceTo),
    check("ledger_entry_side_valid", oneOf(t.side, LEDGER_SIDES)),
    check("ledger_entry_account_valid", oneOf(t.ledgerAccount, LEDGER_ACCOUNTS)),
    currencyCheck("ledger_entry_currency_valid", t.currency),
    check("ledger_entry_amount_positive", sql`${t.amount} > 0`),
    check("ledger_entry_line_no", sql`${t.lineNo} >= 0`),
    check("ledger_entry_service_span", sql`(${t.serviceFrom} is null) = (${t.serviceTo} is null) and coalesce(${t.serviceTo} >= ${t.serviceFrom}, true)`),
    check("ledger_entry_document_line_both", sql`(${t.documentId} is null) = (${t.documentLinePosition} is null)`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- billing cycles (B-02, B-03, B-04, B-15, B-16) ---------- */

/** The cycle's states in order (B-02); `closed` is terminal and locks the period (B-15). */
export const CYCLE_STATES = ["open", "reading_window", "validation", "estimation", "calculation", "review", "issue", "deliver", "completeness", "closed"] as const;
export type CycleState = (typeof CYCLE_STATES)[number];
/** `skip` jumps forward over a state, `retreat` goes back; both carry a reason. */
export const CYCLE_EVENT_KINDS = ["open", "advance", "skip", "retreat", "close"] as const;
export type CycleEventKind = (typeof CYCLE_EVENT_KINDS)[number];
export const CYCLE_FREQUENCIES = ["monthly", "bimonthly", "quarterly"] as const;
export type CycleFrequency = (typeof CYCLE_FREQUENCIES)[number];
export const CYCLE_TRIGGERS = ["on_reading", "batch"] as const;
export type CycleTrigger = (typeof CYCLE_TRIGGERS)[number];
/** What happened to an expected account in a cycle (B-03, B-04). */
export const CYCLE_OUTCOMES = ["billed", "billed_estimate", "exception", "excluded"] as const;
export type CycleOutcomeKind = (typeof CYCLE_OUTCOMES)[number];
export const REVIEW_DECISIONS = ["approve", "hold"] as const;
export const REVIEW_BASES = ["bulk", "sample", "individual"] as const;

/**
 * A billing cycle for one route and period. `state` is a convenience copy of the newest
 * `cycle_event`'s `to_state`; a trigger refuses a change that is not the next logged event
 * (same pattern as `accounts.account_command`). `snapshot_id` is Metering's eligibility
 * snapshot (opaque; null when Metering is not licensed and Accounts' facts were used).
 */
export const cycle = billing.table(
  "cycle",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The billing period, YYYY-MM. */
    period: text("period").notNull(),
    cycleDate: date("cycle_date", { mode: "string" }).notNull(),
    frequency: text("frequency", { enum: CYCLE_FREQUENCIES }).notNull().default("monthly"),
    /** Opaque kernel route. One cycle per route and period. */
    routeId: uuid("route_id").notNull(),
    snapshotId: uuid("snapshot_id"),
    trigger: text("trigger", { enum: CYCLE_TRIGGERS }).notNull().default("batch"),
    state: text("state", { enum: CYCLE_STATES }).notNull().default("open"),
    openedByUserId: uuid("opened_by_user_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cycle_organization_id_id_unique").on(t.organizationId, t.id),
    unique("cycle_route_period_unique").on(t.organizationId, t.routeId, t.period),
    unique("cycle_route_date_unique").on(t.organizationId, t.routeId, t.cycleDate),
    index("cycle_state_idx").on(t.organizationId, t.state, t.period),
    check("cycle_period_valid", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("cycle_state_valid", oneOf(t.state, CYCLE_STATES)),
    check("cycle_frequency_valid", oneOf(t.frequency, CYCLE_FREQUENCIES)),
    check("cycle_trigger_valid", oneOf(t.trigger, CYCLE_TRIGGERS)),
    tenantPolicy(t.organizationId),
  ],
);

/** The append-only log that drives the state machine; `id` is minted by the client (replay). */
export const cycleEvent = billing.table(
  "cycle_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    cycleId: uuid("cycle_id").notNull(),
    seq: integer("seq").notNull(),
    fromState: text("from_state", { enum: CYCLE_STATES }),
    toState: text("to_state", { enum: CYCLE_STATES }).notNull(),
    kind: text("kind", { enum: CYCLE_EVENT_KINDS }).notNull(),
    reason: text("reason"),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull().default("web"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cycle_event_seq_unique").on(t.organizationId, t.cycleId, t.seq),
    foreignKey({ name: "cycle_event_cycle_fk", columns: [t.organizationId, t.cycleId], foreignColumns: [cycle.organizationId, cycle.id] }),
    check("cycle_event_to_valid", oneOf(t.toState, CYCLE_STATES)),
    check("cycle_event_kind_valid", oneOf(t.kind, CYCLE_EVENT_KINDS)),
    check("cycle_event_first", sql`(${t.seq} = 1) = (${t.fromState} is null)`),
    check("cycle_event_reason", sql`${t.kind} in ('open', 'advance', 'close') or length(btrim(coalesce(${t.reason}, ''))) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/** An account the cycle looked at, from the eligibility snapshot (B-03); `expected` accounts need an outcome. */
export const cycleAccount = billing.table(
  "cycle_account",
  {
    organizationId: organizationId(),
    cycleId: uuid("cycle_id").notNull(),
    accountId: uuid("account_id").notNull(),
    servicePointId: uuid("service_point_id"),
    expected: boolean("expected").notNull(),
    /** The snapshot's reason (`eligible`, `no_meter`, ...). */
    reason: text("reason").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "cycle_account_pk", columns: [t.organizationId, t.cycleId, t.accountId] }),
    foreignKey({ name: "cycle_account_cycle_fk", columns: [t.organizationId, t.cycleId], foreignColumns: [cycle.organizationId, cycle.id] }),
    index("cycle_account_account_idx").on(t.organizationId, t.accountId),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * One row per outcome of an expected account; the newest by `seq` is current (insert-only,
 * so a later `billed` after an `exception` is a new row). `exception` links the kernel
 * exception (NF-24); `billed` and `billed_estimate` cite the document. `flagged` marks a bill
 * that needs a look in review (B-16).
 */
export const cycleOutcome = billing.table(
  "cycle_outcome",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    organizationId: organizationId(),
    cycleId: uuid("cycle_id").notNull(),
    accountId: uuid("account_id").notNull(),
    outcome: text("outcome", { enum: CYCLE_OUTCOMES }).notNull(),
    reason: text("reason"),
    exceptionId: uuid("exception_id"),
    documentId: uuid("document_id"),
    amount: money("amount"),
    flagged: boolean("flagged").notNull().default(false),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull().default("web"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cycle_outcome_seq_unique").on(t.seq),
    foreignKey({ name: "cycle_outcome_account_fk", columns: [t.organizationId, t.cycleId, t.accountId], foreignColumns: [cycleAccount.organizationId, cycleAccount.cycleId, cycleAccount.accountId] }),
    index("cycle_outcome_latest_idx").on(t.organizationId, t.cycleId, t.accountId, t.seq),
    check("cycle_outcome_valid", oneOf(t.outcome, CYCLE_OUTCOMES)),
    check("cycle_outcome_reason", sql`${t.outcome} in ('billed', 'billed_estimate') or length(btrim(coalesce(${t.reason}, ''))) > 0`),
    check("cycle_outcome_exception_link", sql`(${t.outcome} = 'exception') = (${t.exceptionId} is not null)`),
    check("cycle_outcome_document", sql`(${t.outcome} in ('billed', 'billed_estimate')) = (${t.documentId} is not null)`),
    tenantPolicy(t.organizationId),
  ],
);

/** A reviewer's decision on one account's outcome (B-16); the newest row per account stands. */
export const cycleReview = billing.table(
  "cycle_review",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    organizationId: organizationId(),
    cycleId: uuid("cycle_id").notNull(),
    accountId: uuid("account_id").notNull(),
    outcomeId: uuid("outcome_id").notNull(),
    decision: text("decision", { enum: REVIEW_DECISIONS }).notNull(),
    basis: text("basis", { enum: REVIEW_BASES }).notNull(),
    reason: text("reason"),
    actorUserId: uuid("actor_user_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cycle_review_seq_unique").on(t.seq),
    foreignKey({ name: "cycle_review_account_fk", columns: [t.organizationId, t.cycleId, t.accountId], foreignColumns: [cycleAccount.organizationId, cycleAccount.cycleId, cycleAccount.accountId] }),
    index("cycle_review_latest_idx").on(t.organizationId, t.cycleId, t.accountId, t.seq),
    check("cycle_review_decision_valid", oneOf(t.decision, REVIEW_DECISIONS)),
    check("cycle_review_basis_valid", oneOf(t.basis, REVIEW_BASES)),
    check("cycle_review_hold_reason", sql`${t.decision} = 'approve' or length(btrim(coalesce(${t.reason}, ''))) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- revenue-protection cases (B-19) ---------- */

export const REVENUE_CASE_KINDS = ["illegal_consumption", "terminated_but_consuming", "unbilled_account", "back_billing"] as const;
export type RevenueCaseKind = (typeof REVENUE_CASE_KINDS)[number];
export const REVENUE_CASE_EVENTS = ["opened", "evidence", "resolved"] as const;
export const REVENUE_CASE_DECISIONS = ["no_action", "false_positive", "back_billed", "penalty_applied", "referred"] as const;
export type RevenueCaseDecision = (typeof REVENUE_CASE_DECISIONS)[number];

/**
 * A revenue-protection case as an append-only event log (B-19, B-12). The `opened` row has
 * `case_id = id` and fixes the kind and account; later `evidence` rows add notes, file ids and
 * facts (`data`); one `resolved` row closes it with a decision and may cite the correction
 * document that back-billed it. Nothing is updated or deleted; the case's state is derived
 * (open until a `resolved` row exists). A trigger refuses an event on an unknown or resolved
 * case, or one that changes the kind or account.
 */
export const revenueCase = billing.table(
  "revenue_case",
  {
    /** The event's id, minted by the client so a retry replays. */
    id: uuid("id").primaryKey().defaultRandom(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    organizationId: organizationId(),
    caseId: uuid("case_id").notNull(),
    event: text("event", { enum: REVENUE_CASE_EVENTS }).notNull(),
    kind: text("kind", { enum: REVENUE_CASE_KINDS }).notNull(),
    /** Opaque Accounts ids. */
    accountId: uuid("account_id").notNull(),
    servicePointId: uuid("service_point_id"),
    title: text("title"),
    detail: text("detail").notNull().default(""),
    /** Facts the event rests on (dials, moved units, the period, amounts as digit strings). */
    data: jsonb("data"),
    /** A `kernel.file` id of the evidence. */
    fileId: uuid("file_id"),
    decision: text("decision", { enum: REVENUE_CASE_DECISIONS }),
    /** The correction document a back-billing posted. */
    documentId: uuid("document_id"),
    exceptionId: uuid("exception_id"),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull().default("web"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("revenue_case_seq_unique").on(t.seq),
    unique("revenue_case_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "revenue_case_case_fk", columns: [t.organizationId, t.caseId], foreignColumns: [t.organizationId, t.id] }),
    index("revenue_case_log_idx").on(t.organizationId, t.caseId, t.seq),
    index("revenue_case_account_idx").on(t.organizationId, t.accountId),
    check("revenue_case_event_valid", oneOf(t.event, REVENUE_CASE_EVENTS)),
    check("revenue_case_kind_valid", oneOf(t.kind, REVENUE_CASE_KINDS)),
    check("revenue_case_decision_valid", sql`${t.decision} is null or ${t.decision} in ('no_action', 'false_positive', 'back_billed', 'penalty_applied', 'referred')`),
    check("revenue_case_opened_self", sql`(${t.event} = 'opened') = (${t.caseId} = ${t.id})`),
    check("revenue_case_opened_title", sql`${t.event} <> 'opened' or length(btrim(coalesce(${t.title}, ''))) > 0`),
    check("revenue_case_decision_on_resolved", sql`(${t.event} = 'resolved') = (${t.decision} is not null)`),
    check("revenue_case_evidence_content", sql`${t.event} <> 'evidence' or ${t.fileId} is not null or length(btrim(${t.detail})) > 0`),
    check("revenue_case_resolved_note", sql`${t.event} <> 'resolved' or length(btrim(${t.detail})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- final bill pending queue (B-12) ---------- */

export const FINAL_BILL_PENDING_EVENTS = ["pending", "issued", "skipped", "superseded"] as const;
export type FinalBillPendingEvent = (typeof FINAL_BILL_PENDING_EVENTS)[number];
export const FINAL_BILL_PENDING_REASONS = ["review_mode", "reading_blocked", "held_bill", "no_dial", "other"] as const;
export type FinalBillPendingReason = (typeof FINAL_BILL_PENDING_REASONS)[number];

/**
 * The "final bill pending" queue as an append-only event log (B-12): a field disconnection whose final bill was not
 * made atomically (review timing, a blocked reading, a held bill, no dial). The `pending` row has `pending_id = id`
 * and fixes the account, the disconnection event and the period; one later terminal row (`issued` with the final bill,
 * `skipped` with a reason, `superseded` by a reconnection in the same period) closes it. Nothing is updated or
 * deleted; the status is derived. `disconnection_event_id` is the id the Accounts command and the final bill key
 * (`final:<id>`) use, so a retry of the same event cannot add a second item. A trigger refuses an event on an unknown
 * or closed item, one that changes the account, and a second item for one disconnection event.
 */
export const finalBillPending = billing.table(
  "final_bill_pending",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    organizationId: organizationId(),
    pendingId: uuid("pending_id").notNull(),
    event: text("event", { enum: FINAL_BILL_PENDING_EVENTS }).notNull(),
    /** Opaque Accounts ids. */
    accountId: uuid("account_id").notNull(),
    servicePointId: uuid("service_point_id"),
    /** The disconnection event's id (the Accounts command id and the final bill key). */
    disconnectionEventId: uuid("disconnection_event_id").notNull(),
    /** Billing period of the disconnection, "YYYY-MM". */
    period: text("period").notNull(),
    /** The final dial the crew read, when there is one. */
    dial: integer("dial"),
    rollover: boolean("rollover").notNull().default(false),
    /** The Metering final reading, opaque, when one was recorded. */
    readingId: uuid("reading_id"),
    /** Only on `pending`. */
    reason: text("reason", { enum: FINAL_BILL_PENDING_REASONS }),
    detail: text("detail").notNull().default(""),
    /** Facts the event rests on (the held code, the turn-off fee charge item, the reconnection id). */
    data: jsonb("data"),
    /** The final bill an `issued` event made. */
    documentId: uuid("document_id"),
    exceptionId: uuid("exception_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    actorUserId: uuid("actor_user_id"),
    source: text("source").notNull().default("web"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("final_bill_pending_seq_unique").on(t.seq),
    unique("final_bill_pending_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "final_bill_pending_pending_fk", columns: [t.organizationId, t.pendingId], foreignColumns: [t.organizationId, t.id] }),
    index("final_bill_pending_log_idx").on(t.organizationId, t.pendingId, t.seq),
    index("final_bill_pending_account_idx").on(t.organizationId, t.accountId),
    uniqueIndex("final_bill_pending_event_unique").on(t.organizationId, t.disconnectionEventId).where(sql`${t.event} = 'pending'`),
    check("final_bill_pending_event_valid", oneOf(t.event, FINAL_BILL_PENDING_EVENTS)),
    check("final_bill_pending_reason_valid", sql`${t.reason} is null or ${t.reason} in ('review_mode', 'reading_blocked', 'held_bill', 'no_dial', 'other')`),
    check("final_bill_pending_head_self", sql`(${t.event} = 'pending') = (${t.pendingId} = ${t.id})`),
    check("final_bill_pending_reason_on_pending", sql`(${t.event} = 'pending') = (${t.reason} is not null)`),
    check("final_bill_pending_period_valid", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("final_bill_pending_dial_valid", sql`${t.dial} is null or ${t.dial} >= 0`),
    check("final_bill_pending_document_on_issued", sql`(${t.event} = 'issued') = (${t.documentId} is not null)`),
    check("final_bill_pending_skipped_note", sql`${t.event} <> 'skipped' or length(btrim(${t.detail})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- payment allocations (P-04, B-17) ---------- */

export const PAYMENT_ALLOCATION_KINDS = ["invoice", "arrears", "credit"] as const;
export type PaymentAllocationKind = (typeof PAYMENT_ALLOCATION_KINDS)[number];

/**
 * Where a payment's money went (P-04): to an open document (`invoice`), to arrears that no
 * document explains, such as a transferred balance (`arrears`), or held as customer credit
 * (`credit`). Append-only: reversing a payment adds one mirror row per allocation
 * (`reverses_allocation_id`), nothing is updated. A document's open amount is derived
 * (total less net allocations less its credit notes), never stored. `payment_event_id` is
 * the id of the raw payment event, opaque (Payments owns it); `transaction_id` is the
 * ledger transaction that posted (or reversed) the payment.
 */
export const paymentAllocation = billing.table(
  "payment_allocation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    paymentEventId: uuid("payment_event_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    accountId: uuid("account_id").notNull(),
    kind: text("kind", { enum: PAYMENT_ALLOCATION_KINDS }).notNull(),
    documentId: uuid("document_id"),
    currency: currency(),
    amount: money("amount").notNull(),
    reversesAllocationId: uuid("reverses_allocation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("payment_allocation_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("payment_allocation_reverses_unique").on(t.organizationId, t.reversesAllocationId).where(sql`${t.reversesAllocationId} is not null`),
    foreignKey({ name: "payment_allocation_transaction_fk", columns: [t.organizationId, t.transactionId], foreignColumns: [ledgerTransaction.organizationId, ledgerTransaction.id] }),
    foreignKey({ name: "payment_allocation_document_fk", columns: [t.organizationId, t.documentId], foreignColumns: [document.organizationId, document.id] }),
    foreignKey({ name: "payment_allocation_reverses_fk", columns: [t.organizationId, t.reversesAllocationId], foreignColumns: [t.organizationId, t.id] }),
    index("payment_allocation_event_idx").on(t.organizationId, t.paymentEventId),
    index("payment_allocation_document_idx").on(t.organizationId, t.documentId).where(sql`${t.documentId} is not null`),
    index("payment_allocation_account_idx").on(t.organizationId, t.accountId),
    currencyCheck("payment_allocation_currency_valid", t.currency),
    check("payment_allocation_kind_valid", oneOf(t.kind, PAYMENT_ALLOCATION_KINDS)),
    check("payment_allocation_amount_positive", sql`${t.amount} > 0`),
    check("payment_allocation_document_kind", sql`coalesce((${t.kind} = 'invoice') = (${t.documentId} is not null), false)`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- imported legacy figures (Phase 8, Q-04 to Q-07) ---------- */

/**
 * An imported opening balance (Q-03, Q-06): the amount posted to the receivable as one `opening_balance`
 * ledger transaction (signed, positive = the customer owes; no transaction for a zero balance), the date it
 * stands at, the cutover date history must not pass, and the legacy system's closing balance at the cutover that
 * the reconciliation gate (M5) compares with the ledger. Insert-only; a rolled-back one is the one whose
 * transaction has a reversal, so nothing here is updated.
 */
export const legacyBalance = billing.table(
  "legacy_balance",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    transactionId: uuid("transaction_id"),
    currency: currency(),
    amount: money("amount").notNull(),
    openingDate: date("opening_date", { mode: "string" }).notNull(),
    cutoverDate: date("cutover_date", { mode: "string" }).notNull(),
    legacyClosing: money("legacy_closing"),
    legacyId: text("legacy_id").notNull(),
    batchId: uuid("batch_id").notNull(),
    /** A rollback adds a row that names the balance it undoes (amount negated, the reversal's transaction); nothing is updated. */
    reversesBalanceId: uuid("reverses_balance_id"),
    createdAt: createdAt(),
    createdByUserId: uuid("created_by_user_id"),
  },
  (t) => [
    unique("legacy_balance_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("legacy_balance_reverses_unique").on(t.organizationId, t.reversesBalanceId).where(sql`${t.reversesBalanceId} is not null`),
    foreignKey({ name: "legacy_balance_reverses_fk", columns: [t.organizationId, t.reversesBalanceId], foreignColumns: [t.organizationId, t.id] }),
    foreignKey({ name: "legacy_balance_transaction_fk", columns: [t.organizationId, t.transactionId], foreignColumns: [ledgerTransaction.organizationId, ledgerTransaction.id] }),
    index("legacy_balance_account_idx").on(t.organizationId, t.accountId),
    currencyCheck("legacy_balance_currency_valid", t.currency),
    check("legacy_balance_dates", sql`${t.openingDate} <= ${t.cutoverDate}`),
    check("legacy_balance_posted", sql`(${t.amount} = 0) = (${t.transactionId} is null)`),
    tenantPolicy(t.organizationId),
  ],
);

export const LEGACY_ADJUSTMENT_TYPES = ["credit_note", "debit_note", "write_off", "rebate", "other"] as const;
export type LegacyAdjustmentType = (typeof LEGACY_ADJUSTMENT_TYPES)[number];
export const LEGACY_REASON_SOURCES = ["stated", "inferred", "unknown"] as const;
export type LegacyReasonSource = (typeof LEGACY_REASON_SOURCES)[number];

/**
 * What an imported legacy adjustment was (Q-07): its type, the reason the legacy system gave or the one inferred
 * from its narrative, or the `unknown` marker when there is none. Points at the document (credit or debit note)
 * or, for a write-off, at the ledger transaction alone. Insert-only.
 */
export const legacyAdjustment = billing.table(
  "legacy_adjustment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    documentId: uuid("document_id"),
    adjustmentType: text("adjustment_type", { enum: LEGACY_ADJUSTMENT_TYPES }).notNull(),
    reason: text("reason"),
    reasonSource: text("reason_source", { enum: LEGACY_REASON_SOURCES }).notNull(),
    currency: currency(),
    /** Signed: positive = the customer owes more. */
    amount: money("amount").notNull(),
    effectiveOn: date("effective_on", { mode: "string" }).notNull(),
    legacyId: text("legacy_id").notNull(),
    batchId: uuid("batch_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ name: "legacy_adjustment_transaction_fk", columns: [t.organizationId, t.transactionId], foreignColumns: [ledgerTransaction.organizationId, ledgerTransaction.id] }),
    index("legacy_adjustment_account_idx").on(t.organizationId, t.accountId),
    currencyCheck("legacy_adjustment_currency_valid", t.currency),
    check("legacy_adjustment_type_valid", oneOf(t.adjustmentType, LEGACY_ADJUSTMENT_TYPES)),
    check("legacy_adjustment_reason_source_valid", oneOf(t.reasonSource, LEGACY_REASON_SOURCES)),
    // The marker: no reason means it is flagged unknown, never silently blank.
    check("legacy_adjustment_reason_marker", sql`(${t.reasonSource} = 'unknown') = (${t.reason} is null)`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * An accepted legacy variance (Q-06, M5): the explicit, authorised acceptance that an account's imported ledger
 * differs from the legacy closing balance. The difference is posted as one `legacy_variance` ledger transaction
 * (source `migration`, dated at the cutover, receivable against `opening_clearing`); this row says who accepted it,
 * why, and what the figures were. Insert-only: a variance is undone only by a reversal transaction, so whether one
 * is still in force is derived from the ledger.
 */
export const legacyVariance = billing.table(
  "legacy_variance",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    accountId: uuid("account_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    currency: currency(),
    /** Signed effect on the receivable: legacy closing less the computed closing; positive = the customer owes more. */
    amount: money("amount").notNull(),
    computedBefore: money("computed_before").notNull(),
    legacyClosing: money("legacy_closing").notNull(),
    cutoverDate: date("cutover_date", { mode: "string" }).notNull(),
    reason: text("reason").notNull(),
    acceptedByUserId: uuid("accepted_by_user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("legacy_variance_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "legacy_variance_transaction_fk", columns: [t.organizationId, t.transactionId], foreignColumns: [ledgerTransaction.organizationId, ledgerTransaction.id] }),
    index("legacy_variance_account_idx").on(t.organizationId, t.accountId),
    currencyCheck("legacy_variance_currency_valid", t.currency),
    check("legacy_variance_nonzero", sql`${t.amount} <> 0`),
    check("legacy_variance_adds_up", sql`${t.computedBefore} + ${t.amount} = ${t.legacyClosing}`),
    check("legacy_variance_reason_present", sql`length(btrim(${t.reason})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);
