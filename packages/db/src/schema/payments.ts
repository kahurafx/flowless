import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgSchema, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { PAYMENT_CHANNELS, PAYMENT_STATES, RECONCILIATION_KINDS } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Payments module's raw events and their state log (P-02, P-03, P-05, NF-22).
 *
 * - `payment_event` is the immutable record of what a provider (or a cashier) told us: the raw
 *   payload, channel, provider reference, amount in bigint minor units and currency. The app
 *   role has no UPDATE or DELETE. A reference is unique per organization and channel among
 *   originals; a repeat is stored as its own row with `duplicate_of_event_id` set and is never
 *   posted.
 * - `payment_transition` is the append-only state log (P-05). A payment's state is its newest
 *   row, never an editable field. `step` numbers the rows per payment from 1; a trigger
 *   (`payments.guard_payment_transition`) requires each row to start where the previous ended
 *   and to be a move `payments.is_valid_move` allows. `account_id` (the matched Accounts id)
 *   and `transaction_id` (Billing's ledger transaction) are carried forward, opaque ids with no
 *   foreign key.
 */
export const payments = pgSchema("payments");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

/** How a step reached the system, as the audit log names it. */
export const PAYMENT_SOURCES = ["web", "mobile", "api", "import", "system", "support"] as const;

export const paymentEvent = payments.table(
  "payment_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    channel: text("channel", { enum: PAYMENT_CHANNELS }).notNull(),
    /** The provider's own reference (M-Pesa code, bank reference, receipt number), trimmed. */
    providerReference: text("provider_reference").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    /** What the payer typed as the account (M-Pesa BillRefNumber): the only thing a payment is matched on (P-03). */
    accountReference: text("account_reference"),
    payerPhone: text("payer_phone"),
    payerName: text("payer_name"),
    /** An Accounts application this payment is for (new-connection invoice), opaque; set by the adapter, not guessed. */
    applicationId: uuid("application_id"),
    /** The raw payload exactly as the provider sent it. */
    payload: jsonb("payload").$type<unknown>().notNull(),
    /** When the provider says it happened. */
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set on a repeat of a reference already recorded: the original it repeats. */
    duplicateOfEventId: uuid("duplicate_of_event_id"),
  },
  (t) => [
    unique("payment_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "payment_event_duplicate_of_fk", columns: [t.organizationId, t.duplicateOfEventId], foreignColumns: [t.organizationId, t.id] }),
    uniqueIndex("payment_event_reference_unique")
      .on(t.organizationId, t.channel, t.providerReference)
      .where(sql`${t.duplicateOfEventId} is null`),
    index("payment_event_reference_idx").on(t.organizationId, t.channel, t.providerReference),
    index("payment_event_queue_idx").on(t.organizationId, t.occurredAt.desc(), t.id.desc()),
    check("payment_event_channel_valid", oneOf(t.channel, PAYMENT_CHANNELS)),
    check("payment_event_amount_positive", sql`${t.amount} > 0`),
    check("payment_event_currency_valid", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("payment_event_reference_present", sql`length(btrim(${t.providerReference})) > 0 and ${t.providerReference} = btrim(${t.providerReference})`),
    check("payment_event_duplicate_not_self", sql`${t.duplicateOfEventId} is distinct from ${t.id}`),
    tenantPolicy(t.organizationId),
  ],
);

export const paymentTransition = payments.table(
  "payment_transition",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    paymentEventId: uuid("payment_event_id").notNull(),
    /** 1, 2, 3 ... per payment. */
    step: integer("step").notNull(),
    fromState: text("from_state", { enum: PAYMENT_STATES }),
    toState: text("to_state", { enum: PAYMENT_STATES }).notNull(),
    /** The Accounts account the payment is matched to, carried forward once set. */
    accountId: uuid("account_id"),
    /** Billing's ledger transaction that posted the payment, carried forward once set. */
    transactionId: uuid("transaction_id"),
    reason: text("reason").notNull().default(""),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    actorUserId: uuid("actor_user_id"),
    source: text("source", { enum: PAYMENT_SOURCES }).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payment_transition_step_unique").on(t.organizationId, t.paymentEventId, t.step),
    foreignKey({ name: "payment_transition_event_fk", columns: [t.organizationId, t.paymentEventId], foreignColumns: [paymentEvent.organizationId, paymentEvent.id] }),
    index("payment_transition_state_idx").on(t.organizationId, t.toState, t.occurredAt.desc()),
    index("payment_transition_account_idx").on(t.organizationId, t.accountId).where(sql`${t.accountId} is not null`),
    check("payment_transition_step_positive", sql`${t.step} >= 1`),
    check("payment_transition_first_has_no_from", sql`(${t.step} = 1) = (${t.fromState} is null)`),
    check("payment_transition_from_valid", sql`${t.fromState} is null or ${oneOf(t.fromState!, PAYMENT_STATES)}`),
    check("payment_transition_to_valid", oneOf(t.toState, PAYMENT_STATES)),
    check("payment_transition_source_valid", oneOf(t.source, PAYMENT_SOURCES)),
    check("payment_transition_allocated_has_transaction", sql`${t.toState} <> 'allocated' or ${t.transactionId} is not null`),
    check("payment_transition_matched_has_account", sql`${t.toState} not in ('matched', 'allocated') or ${t.accountId} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Receipts (P-10): one per posted payment, numbered per organization from `receipt_counter`
 * (the same counter-row technique as Tariffs' invoice numbers: one statement, row lock held to
 * the end of the transaction, so numbers are unique and a rolled-back one is given back).
 * Append-only for the app role; a cancelled receipt is a reversed payment, never an edit here.
 */
export const receiptCounter = payments.table(
  "receipt_counter",
  {
    organizationId: organizationId().primaryKey(),
    nextValue: bigint("next_value", { mode: "number" }).notNull(),
  },
  (t) => [check("receipt_counter_positive", sql`${t.nextValue} >= 1`), tenantPolicy(t.organizationId)],
);

export const paymentReceipt = payments.table(
  "payment_receipt",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    paymentEventId: uuid("payment_event_id").notNull(),
    /** The number shown to the payer, e.g. "RCT-000001". */
    number: text("number").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    /** The account the payment was posted to, opaque. */
    accountId: uuid("account_id").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    issuedByUserId: uuid("issued_by_user_id"),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payment_receipt_organization_id_id_unique").on(t.organizationId, t.id),
    unique("payment_receipt_payment_unique").on(t.organizationId, t.paymentEventId),
    unique("payment_receipt_number_unique").on(t.organizationId, t.number),
    unique("payment_receipt_sequence_unique").on(t.organizationId, t.sequence),
    foreignKey({ name: "payment_receipt_event_fk", columns: [t.organizationId, t.paymentEventId], foreignColumns: [paymentEvent.organizationId, paymentEvent.id] }),
    check("payment_receipt_amount_positive", sql`${t.amount} > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/** The providers an organization can configure (P-01, P-11); each has one adapter in `modules/payments/providers`. */
export const PAYMENT_PROVIDERS = ["mpesa", "bank", "card"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/**
 * A provider's credentials for one organization (P-11, NF-04), one row per version, append-only.
 * `ciphertext` is the whole credential object (paybill or till, keys, secrets, callback secret)
 * sealed with AES-256-GCM, bound to the organization and provider; it is never selected by a
 * list or detail query and never returned by a procedure. `masked` is what staff may see
 * (last characters only), computed when the version is written. The newest version is in
 * force; disabling is a new version with `enabled = false`.
 */
export const providerCredential = payments.table(
  "provider_credential",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    provider: text("provider", { enum: PAYMENT_PROVIDERS }).notNull(),
    version: integer("version").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    ciphertext: text("ciphertext").notNull(),
    masked: jsonb("masked").$type<Record<string, string>>().notNull().default({}),
    reason: text("reason").notNull().default(""),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("provider_credential_version_unique").on(t.organizationId, t.provider, t.version),
    check("provider_credential_provider_valid", oneOf(t.provider, PAYMENT_PROVIDERS)),
    check("provider_credential_version_positive", sql`${t.version} >= 1`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Provider callbacks exactly as received (NF-20): the HTTP route handler verifies the callback,
 * inserts the raw body here and queues a job, nothing else. Insert-only; one row per
 * (organization, provider, dedupe key) so a provider that retries is stored once.
 */
export const callbackInbox = payments.table(
  "callback_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    provider: text("provider", { enum: PAYMENT_PROVIDERS }).notNull(),
    /** Which of the provider's callbacks this is (for M-Pesa: confirmation or stk). */
    kind: text("kind").notNull(),
    /** The provider's own id for the callback when it has one, else a hash of the body. */
    dedupeKey: text("dedupe_key").notNull(),
    /** The body byte for byte (a signature is checked against it). */
    rawBody: text("raw_body").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("callback_inbox_organization_id_id_unique").on(t.organizationId, t.id),
    unique("callback_inbox_dedupe_unique").on(t.organizationId, t.provider, t.dedupeKey),
    check("callback_inbox_provider_valid", oneOf(t.provider, PAYMENT_PROVIDERS)),
    index("callback_inbox_received_idx").on(t.organizationId, t.receivedAt.desc()),
    tenantPolicy(t.organizationId),
  ],
);

/** What the worker did with an inbox row (insert-only, one per row): the processed payment, or why it was ignored. */
export const callbackResult = payments.table(
  "callback_result",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    inboxId: uuid("inbox_id").notNull(),
    outcome: text("outcome", { enum: ["processed", "ignored"] }).notNull(),
    paymentEventId: uuid("payment_event_id"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("callback_result_inbox_unique").on(t.organizationId, t.inboxId),
    foreignKey({ name: "callback_result_inbox_fk", columns: [t.organizationId, t.inboxId], foreignColumns: [callbackInbox.organizationId, callbackInbox.id] }),
    check("callback_result_outcome_valid", oneOf(t.outcome, ["processed", "ignored"])),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Daily reconciliation (P-08, NF-23). A run is one pass over one organization's day. It is
 * written whole, at the end, so it is insert-only like the rest of the ledger-adjacent history:
 * re-running a day adds run 2, 3 ... and the newest is current. `provider_total` is null when no
 * provider report covered any channel. Totals are bigint minor units and tie to the items.
 */
export const reconciliationRun = payments.table(
  "reconciliation_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The day reconciled, in the organization's time zone. */
    day: date("day", { mode: "string" }).notNull(),
    runNo: integer("run_no").notNull(),
    trigger: text("trigger", { enum: ["schedule", "manual"] }).notNull(),
    actorUserId: uuid("actor_user_id"),
    timeZone: text("time_zone").notNull(),
    /** Provider report sources used and the channels each covered. */
    providerSources: jsonb("provider_sources").$type<{ name: string; channels: string[] }[]>().notNull().default([]),
    providerTotal: bigint("provider_total", { mode: "bigint" }),
    flowlessTotal: bigint("flowless_total", { mode: "bigint" }).notNull(),
    ledgerTotal: bigint("ledger_total", { mode: "bigint" }).notNull(),
    /** Counts per kind and the exception and reconciled figures. */
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull().default({}),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("reconciliation_run_organization_id_id_unique").on(t.organizationId, t.id),
    unique("reconciliation_run_day_no_unique").on(t.organizationId, t.day, t.runNo),
    check("reconciliation_run_no_positive", sql`${t.runNo} >= 1`),
    check("reconciliation_run_trigger_valid", oneOf(t.trigger, ["schedule", "manual"])),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * One result of a run (append-only). `key` is stable across the runs of a day (kind, channel and
 * reference or payment id) and is what exceptions and acceptances are keyed on. `difference` is
 * provider minus Flowless for provider kinds, and ledger minus expected for ledger kinds.
 */
export const reconciliationItem = payments.table(
  "reconciliation_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    runId: uuid("run_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    key: text("key").notNull(),
    kind: text("kind", { enum: RECONCILIATION_KINDS }).notNull(),
    channel: text("channel", { enum: PAYMENT_CHANNELS }),
    providerReference: text("provider_reference"),
    paymentEventId: uuid("payment_event_id"),
    providerAmount: bigint("provider_amount", { mode: "bigint" }),
    flowlessAmount: bigint("flowless_amount", { mode: "bigint" }),
    ledgerAmount: bigint("ledger_amount", { mode: "bigint" }),
    difference: bigint("difference", { mode: "bigint" }).notNull().default(sql`0`),
    /** Staff accepted this discrepancy for this day (`reconciliation_resolution`). */
    accepted: boolean("accepted").notNull().default(false),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    unique("reconciliation_item_run_key_unique").on(t.organizationId, t.runId, t.key),
    foreignKey({ name: "reconciliation_item_run_fk", columns: [t.organizationId, t.runId], foreignColumns: [reconciliationRun.organizationId, reconciliationRun.id] }),
    index("reconciliation_item_day_idx").on(t.organizationId, t.day, t.kind),
    check("reconciliation_item_kind_valid", oneOf(t.kind, RECONCILIATION_KINDS)),
    tenantPolicy(t.organizationId),
  ],
);

/** Staff accepted a discrepancy with a reason (append-only; one per day and item key). The audit log has it too. */
export const reconciliationResolution = payments.table(
  "reconciliation_resolution",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    day: date("day", { mode: "string" }).notNull(),
    itemKey: text("item_key").notNull(),
    kind: text("kind", { enum: RECONCILIATION_KINDS }).notNull(),
    reason: text("reason").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("reconciliation_resolution_key_unique").on(t.organizationId, t.day, t.itemKey),
    check("reconciliation_resolution_reason_present", sql`length(btrim(${t.reason})) > 0`),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * Other references a provider reports one payment under (P6-5): an STK push is recorded under
 * its CheckoutRequestID, and the same money later arrives as a C2B confirmation under the M-Pesa
 * receipt number. Insert-only; a reference is an alias of at most one payment per organization.
 */
export const paymentAlias = payments.table(
  "payment_alias",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    paymentEventId: uuid("payment_event_id").notNull(),
    reference: text("reference").notNull(),
    kind: text("kind").notNull().default("receipt_number"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payment_alias_reference_unique").on(t.organizationId, t.reference),
    foreignKey({ name: "payment_alias_event_fk", columns: [t.organizationId, t.paymentEventId], foreignColumns: [paymentEvent.organizationId, paymentEvent.id] }),
    index("payment_alias_event_idx").on(t.organizationId, t.paymentEventId),
    check("payment_alias_reference_present", sql`length(btrim(${t.reference})) > 0 and ${t.reference} = btrim(${t.reference})`),
    tenantPolicy(t.organizationId),
  ],
);

/** The channels a bank statement file may be recorded under (P-01): same channel as the API so a reference is one payment. */
export const STATEMENT_CHANNELS = ["bank", "card", "mpesa_c2b"] as const;
export const STATEMENT_OUTCOMES = ["recorded", "advanced", "duplicate", "rejected", "skipped", "failed"] as const;

/**
 * A bank statement upload (P-01, P-07), insert-only. `id` is minted by the client so staging
 * again is a replay; `format` is the column mapping in force when the file was read (a later
 * change of the setting does not rewrite history). The counts are of the parsed rows.
 */
export const statementBatch = payments.table(
  "statement_batch",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    /** The file in the kernel's file service (opaque). */
    fileId: uuid("file_id").notNull(),
    fileName: text("file_name").notNull(),
    channel: text("channel", { enum: STATEMENT_CHANNELS }).notNull(),
    format: jsonb("format").$type<Record<string, unknown>>().notNull(),
    rowCount: integer("row_count").notNull(),
    validCount: integer("valid_count").notNull(),
    errorCount: integer("error_count").notNull(),
    skippedCount: integer("skipped_count").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("statement_batch_organization_id_id_unique").on(t.organizationId, t.id),
    check("statement_batch_channel_valid", oneOf(t.channel, STATEMENT_CHANNELS)),
    check("statement_batch_counts", sql`${t.rowCount} >= 0 and ${t.validCount} + ${t.errorCount} + ${t.skippedCount} = ${t.rowCount}`),
    tenantPolicy(t.organizationId),
  ],
);

/** One line of a staged statement: the raw text, what was read from it and what was wrong with it. Insert-only. */
export const statementRow = payments.table(
  "statement_row",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    /** 1-based line number in the file. */
    rowNumber: integer("row_number").notNull(),
    raw: text("raw").notNull(),
    reference: text("reference"),
    amount: bigint("amount", { mode: "bigint" }),
    currency: text("currency"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    accountReference: text("account_reference"),
    payerName: text("payer_name"),
    payerPhone: text("payer_phone"),
    errors: jsonb("errors").$type<string[]>().notNull().default([]),
    /** Set for a line that is not a payment (a debit, a blank). */
    skipReason: text("skip_reason"),
  },
  (t) => [
    unique("statement_row_unique").on(t.organizationId, t.batchId, t.rowNumber),
    foreignKey({ name: "statement_row_batch_fk", columns: [t.organizationId, t.batchId], foreignColumns: [statementBatch.organizationId, statementBatch.id] }),
    tenantPolicy(t.organizationId),
  ],
);

/** A batch is committed at most once. Insert-only. */
export const statementCommit = payments.table(
  "statement_commit",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    committedByUserId: uuid("committed_by_user_id").notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull().defaultNow(),
    summary: jsonb("summary").$type<Record<string, number>>().notNull().default({}),
  },
  (t) => [
    unique("statement_commit_batch_unique").on(t.organizationId, t.batchId),
    foreignKey({ name: "statement_commit_batch_fk", columns: [t.organizationId, t.batchId], foreignColumns: [statementBatch.organizationId, statementBatch.id] }),
    tenantPolicy(t.organizationId),
  ],
);

/** What committing did with each line (P-07): the payment it became, or why it did not. Insert-only. */
export const statementRowOutcome = payments.table(
  "statement_row_outcome",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    batchId: uuid("batch_id").notNull(),
    rowNumber: integer("row_number").notNull(),
    outcome: text("outcome", { enum: STATEMENT_OUTCOMES }).notNull(),
    paymentEventId: uuid("payment_event_id"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("statement_row_outcome_unique").on(t.organizationId, t.batchId, t.rowNumber),
    foreignKey({ name: "statement_row_outcome_row_fk", columns: [t.organizationId, t.batchId, t.rowNumber], foreignColumns: [statementRow.organizationId, statementRow.batchId, statementRow.rowNumber] }),
    check("statement_row_outcome_valid", oneOf(t.outcome, STATEMENT_OUTCOMES)),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * A claim by transaction code (P-07): someone says a provider code is their payment for an
 * account. Insert-only; whether it is open is the absence of a resolution. The code may not
 * have arrived yet, so there is no foreign key to a payment: the claim is matched to a payment
 * by reference when read. `account_id` is the account the number resolved to when claimed.
 */
export const paymentClaim = payments.table(
  "payment_claim",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Trimmed, upper case. */
    transactionCode: text("transaction_code").notNull(),
    /** The account number as claimed, trimmed, upper case. */
    accountNumber: text("account_number").notNull(),
    accountId: uuid("account_id"),
    claimedByUserId: uuid("claimed_by_user_id"),
    source: text("source", { enum: PAYMENT_SOURCES }).notNull(),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payment_claim_organization_id_id_unique").on(t.organizationId, t.id),
    index("payment_claim_code_idx").on(t.organizationId, t.transactionCode),
    index("payment_claim_account_idx").on(t.organizationId, t.accountId).where(sql`${t.accountId} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

export const CLAIM_OUTCOMES = ["confirmed", "rejected", "superseded"] as const;

/** How a claim ended (one per claim, insert-only). */
export const paymentClaimResolution = payments.table(
  "payment_claim_resolution",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    claimId: uuid("claim_id").notNull(),
    outcome: text("outcome", { enum: CLAIM_OUTCOMES }).notNull(),
    paymentEventId: uuid("payment_event_id"),
    decidedByUserId: uuid("decided_by_user_id"),
    reason: text("reason").notNull().default(""),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payment_claim_resolution_claim_unique").on(t.organizationId, t.claimId),
    foreignKey({ name: "payment_claim_resolution_claim_fk", columns: [t.organizationId, t.claimId], foreignColumns: [paymentClaim.organizationId, paymentClaim.id] }),
    check("payment_claim_resolution_outcome_valid", oneOf(t.outcome, CLAIM_OUTCOMES)),
    tenantPolicy(t.organizationId),
  ],
);
