import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { DISAGREEMENT_ORIGINS, DISAGREEMENT_PRIORITIES, DISAGREEMENT_REASONS, DISAGREEMENT_STEP_KINDS, ELIGIBILITY_REASONS, MAX_DIAL_DIGITS, METER_DIRECTIONS, METER_KINDS, METER_STATUSES, READING_OUTCOMES, MIN_DIAL_DIGITS, READING_PURPOSES, READING_QUALITIES, READING_SOURCES, READING_STATUSES } from "@flowless/shared-types";
import { tenantPolicy } from "../tenant";
import { organization } from "./auth";

/**
 * The Metering module's meter register and readings (M-01 to M-07, M-11, NF-22).
 *
 * - `meter` is the register; its status is the current state and changes only together with a
 *   new `meter_event` (trigger `metering.guard_meter_status`), so the lifecycle is always logged.
 * - `installation` puts a meter on a service point from `installed_at` to `removed_at`. The
 *   service point is an opaque Accounts id (no foreign key, no cross-module read).
 * - `reading` is append-only (the app role has no UPDATE or DELETE). Its status (valid, voided,
 *   superseded) and whether it has been cleared for billing live in the append-only
 *   `reading_status` log; the newest row decides. The previous reading, consumption and
 *   baseline are derived by queries, never stored.
 * - Estimates (`source = 'estimate'`) are a separate type and never a baseline.
 */
export const metering = pgSchema("metering");

const organizationId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id);

const oneOf = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

/** How a step reached the system, as the audit log names it. */
export const METERING_SOURCES = ["web", "mobile", "api", "import", "system", "support"] as const;

export const METER_EVENT_KINDS = ["register", "status_change", "install", "remove", "replace"] as const;
export type MeterEventKind = (typeof METER_EVENT_KINDS)[number];

/* ---------- the register (M-01) ---------- */

export const meter = metering.table(
  "meter",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    serial: text("serial").notNull(),
    model: text("model").notNull().default(""),
    dialDigits: integer("dial_digits").notNull(),
    status: text("status", { enum: METER_STATUSES }).notNull(),
    /** M-12: a customer meter, or a bulk (DMA) or master (scheme) meter that measures supply. */
    kind: text("kind", { enum: METER_KINDS }).notNull().default("customer"),
    /** M-12: the DMA a bulk meter measures (an opaque kernel area id). */
    dmaId: uuid("dma_id"),
    /** R-01: a bulk or master meter's flow direction (`inlet` or `outlet`); null for a customer meter. Fixed at registration. */
    direction: text("direction", { enum: METER_DIRECTIONS }),
    /** The event that put the meter in this status; set with every status change (trigger). */
    statusEventId: uuid("status_event_id"),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdByUserId: uuid("created_by_user_id"),
  },
  (t) => [
    unique("meter_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("meter_serial_unique").on(t.organizationId, sql`lower(btrim(${t.serial}))`),
    check("meter_status_valid", oneOf(t.status, METER_STATUSES)),
    check("meter_kind_valid", oneOf(t.kind, METER_KINDS)),
    check("meter_customer_has_no_dma", sql`${t.kind} <> 'customer' or ${t.dmaId} is null`),
    check("meter_direction_valid", sql`${t.direction} is null or ${oneOf(t.direction, METER_DIRECTIONS)}`),
    check("meter_direction_only_supply", sql`(${t.kind} = 'customer') = (${t.direction} is null)`),
    check("meter_serial_present", sql`length(btrim(${t.serial})) > 0`),
    check("meter_dial_digits_valid", sql`${t.dialDigits} between ${sql.raw(String(MIN_DIAL_DIGITS))} and ${sql.raw(String(MAX_DIAL_DIGITS))}`),
    index("meter_status_idx").on(t.organizationId, t.status),
    tenantPolicy(t.organizationId),
  ],
);

/** Every lifecycle step of a meter, append-only, with a client-mintable id (a retried step returns the earlier one). */
export const meterEvent = metering.table(
  "meter_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    meterId: uuid("meter_id").notNull(),
    kind: text("kind", { enum: METER_EVENT_KINDS }).notNull(),
    fromStatus: text("from_status", { enum: METER_STATUSES }),
    toStatus: text("to_status", { enum: METER_STATUSES }).notNull(),
    reason: text("reason").notNull().default(""),
    actorUserId: uuid("actor_user_id"),
    source: text("source", { enum: METERING_SOURCES }).notNull(),
    payload: jsonb("payload").notNull().default({}),
    /** What the request was, so a retry is told from a different request under the same id. */
    fingerprint: text("fingerprint").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("meter_event_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "meter_event_meter_fk", columns: [t.organizationId, t.meterId], foreignColumns: [meter.organizationId, meter.id] }),
    check("meter_event_kind_valid", oneOf(t.kind, METER_EVENT_KINDS)),
    check("meter_event_to_valid", oneOf(t.toStatus, METER_STATUSES)),
    index("meter_event_meter_idx").on(t.organizationId, t.meterId, t.occurredAt),
    tenantPolicy(t.organizationId),
  ],
);

/** A meter on a service point from `installed_at` until `removed_at` (null while it is there). */
export const installation = metering.table(
  "installation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    meterId: uuid("meter_id").notNull(),
    /** Opaque Accounts service point. */
    servicePointId: uuid("service_point_id").notNull(),
    installedAt: timestamp("installed_at", { withTimezone: true }).notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    installedByUserId: uuid("installed_by_user_id"),
    removedByUserId: uuid("removed_by_user_id"),
    removalReason: text("removal_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("installation_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "installation_meter_fk", columns: [t.organizationId, t.meterId], foreignColumns: [meter.organizationId, meter.id] }),
    check("installation_span_valid", sql`${t.removedAt} is null or ${t.removedAt} >= ${t.installedAt}`),
    uniqueIndex("installation_meter_open").on(t.organizationId, t.meterId).where(sql`${t.removedAt} is null`),
    uniqueIndex("installation_service_point_open").on(t.organizationId, t.servicePointId).where(sql`${t.removedAt} is null`),
    index("installation_service_point_idx").on(t.organizationId, t.servicePointId, t.installedAt),
    index("installation_meter_idx").on(t.organizationId, t.meterId, t.installedAt),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- readings (M-02 to M-05, M-07, M-11) ---------- */

/**
 * One reading, as it was taken. `id` is minted by the device or caller, so a retried sync
 * returns the earlier row. `flags` are the validation findings at entry (M-05).
 */
export const reading = metering.table(
  "reading",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    meterId: uuid("meter_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    /** Opaque Accounts ids, as they were when the reading was taken. */
    servicePointId: uuid("service_point_id").notNull(),
    accountId: uuid("account_id"),
    /** The dial value, whole units. */
    value: bigint("value", { mode: "number" }).notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    source: text("source", { enum: READING_SOURCES }).notNull(),
    purpose: text("purpose", { enum: READING_PURPOSES }).notNull().default("routine"),
    readerUserId: uuid("reader_user_id"),
    /** A `kernel.file` id (subject kind `reading`); the bytes live in object storage. */
    photoFileId: uuid("photo_file_id"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    quality: text("quality", { enum: READING_QUALITIES }).notNull().default("good"),
    note: text("note").notNull().default(""),
    flags: text("flags").array().notNull().default(sql`'{}'::text[]`),
    /** The reading this one corrects (the older one gets a `superseded` status row). */
    replacesReadingId: uuid("replaces_reading_id"),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [
    unique("reading_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "reading_meter_fk", columns: [t.organizationId, t.meterId], foreignColumns: [meter.organizationId, meter.id] }),
    foreignKey({ name: "reading_installation_fk", columns: [t.organizationId, t.installationId], foreignColumns: [installation.organizationId, installation.id] }),
    foreignKey({ name: "reading_replaces_fk", columns: [t.organizationId, t.replacesReadingId], foreignColumns: [t.organizationId, t.id] }),
    uniqueIndex("reading_replaces_unique").on(t.organizationId, t.replacesReadingId).where(sql`${t.replacesReadingId} is not null`),
    check("reading_value_not_negative", sql`${t.value} >= 0`),
    check("reading_source_valid", oneOf(t.source, READING_SOURCES)),
    check("reading_purpose_valid", oneOf(t.purpose, READING_PURPOSES)),
    check("reading_quality_valid", oneOf(t.quality, READING_QUALITIES)),
    // An estimate is a separate type: always routine, never a boundary reading of a meter.
    check("reading_estimate_routine", sql`${t.source} <> 'estimate' or ${t.purpose} = 'routine'`),
    check(
      "reading_gps_valid",
      sql`(${t.latitude} is null and ${t.longitude} is null) or (${t.latitude} between -90 and 90 and ${t.longitude} between -180 and 180)`,
    ),
    index("reading_meter_read_idx").on(t.organizationId, t.meterId, t.readAt, t.recordedAt),
    index("reading_service_point_read_idx").on(t.organizationId, t.servicePointId, t.readAt, t.recordedAt),
    index("reading_account_idx").on(t.organizationId, t.accountId, t.readAt),
    // The unfiltered readings list (newest first) reads 50 rows from this instead of sorting every reading of the tenant (P5-8: 323 ms to 2 ms at 1.3 million readings).
    index("reading_org_read_idx").on(t.organizationId, t.readAt.desc(), t.recordedAt.desc()),
    tenantPolicy(t.organizationId),
  ],
);

/**
 * The append-only status log of a reading (M-02): the newest `seq` decides. Every reading has
 * a first row written with it (a deferred trigger checks). `cleared` says the reading may be
 * billed automatically: it raised no blocking flag, or someone approved it. A confirmed
 * dial rollover (M-07) is recorded here, because the reading itself never changes.
 */
export const readingStatus = metering.table(
  "reading_status",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: organizationId(),
    readingId: uuid("reading_id").notNull(),
    status: text("status", { enum: READING_STATUSES }).notNull(),
    cleared: boolean("cleared").notNull(),
    rolloverConfirmed: boolean("rollover_confirmed").notNull().default(false),
    reason: text("reason").notNull().default(""),
    actorUserId: uuid("actor_user_id"),
    source: text("source", { enum: METERING_SOURCES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "reading_status_reading_fk", columns: [t.organizationId, t.readingId], foreignColumns: [reading.organizationId, reading.id] }),
    check("reading_status_valid", oneOf(t.status, READING_STATUSES)),
    check("reading_status_voided_not_cleared", sql`${t.status} = 'valid' or ${t.cleared} = false`),
    index("reading_status_latest_idx").on(t.organizationId, t.readingId, t.seq.desc()),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- outcomes and attempts (M-06, M-09) ---------- */

/**
 * One visit to read a service point (M-06): what the technician found (`outcome`), condition
 * tags, a note and a photo. Append-only. A `read_ok` attempt links the reading it produced;
 * the others have none. The consecutive-miss counter (M-09) is derived from these rows and
 * the readings, never stored. `id` is minted by the device so a retried sync returns the same row.
 */
export const readAttempt = metering.table(
  "read_attempt",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Opaque Accounts ids as they were at the visit. */
    servicePointId: uuid("service_point_id").notNull(),
    accountId: uuid("account_id"),
    meterId: uuid("meter_id"),
    /** The eligibility snapshot's cycle date this visit served, when it served one. */
    cycleDate: date("cycle_date", { mode: "string" }),
    outcome: text("outcome", { enum: READING_OUTCOMES }).notNull(),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    note: text("note").notNull().default(""),
    photoFileId: uuid("photo_file_id"),
    readingId: uuid("reading_id"),
    readerUserId: uuid("reader_user_id"),
    source: text("source", { enum: METERING_SOURCES }).notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [
    unique("read_attempt_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({ name: "read_attempt_reading_fk", columns: [t.organizationId, t.readingId], foreignColumns: [reading.organizationId, reading.id] }),
    check("read_attempt_outcome_valid", oneOf(t.outcome, READING_OUTCOMES)),
    check("read_attempt_reading_only_when_read", sql`${t.readingId} is null or ${t.outcome} = 'read_ok'`),
    index("read_attempt_service_point_idx").on(t.organizationId, t.servicePointId, t.attemptedAt.desc()),
    index("read_attempt_cycle_idx").on(t.organizationId, t.cycleDate).where(sql`${t.cycleDate} is not null`),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- eligibility snapshot (M-08) ---------- */

/** One snapshot per route and cycle date; insert-only, immutable once taken. Reading tasks and billing derive from it. */
export const eligibilitySnapshot = metering.table(
  "eligibility_snapshot",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Opaque kernel route id. */
    routeId: uuid("route_id").notNull(),
    cycleDate: date("cycle_date", { mode: "string" }).notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
    takenByUserId: uuid("taken_by_user_id"),
    source: text("source", { enum: METERING_SOURCES }).notNull(),
  },
  (t) => [
    unique("eligibility_snapshot_organization_id_id_unique").on(t.organizationId, t.id),
    unique("eligibility_snapshot_route_cycle_unique").on(t.organizationId, t.routeId, t.cycleDate),
    tenantPolicy(t.organizationId),
  ],
);

export const eligibilityRow = metering.table(
  "eligibility_row",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    snapshotId: uuid("snapshot_id").notNull(),
    accountId: uuid("account_id").notNull(),
    servicePointId: uuid("service_point_id").notNull(),
    routeId: uuid("route_id").notNull(),
    meterId: uuid("meter_id"),
    /** Walking sequence on the route (S); null until Accounts holds one. */
    walkingSequence: integer("walking_sequence"),
    eligible: boolean("eligible").notNull(),
    reason: text("reason", { enum: ELIGIBILITY_REASONS }).notNull(),
  },
  (t) => [
    foreignKey({ name: "eligibility_row_snapshot_fk", columns: [t.organizationId, t.snapshotId], foreignColumns: [eligibilitySnapshot.organizationId, eligibilitySnapshot.id] }),
    unique("eligibility_row_snapshot_sp_unique").on(t.snapshotId, t.servicePointId),
    check("eligibility_row_reason_valid", oneOf(t.reason, ELIGIBILITY_REASONS)),
    check("eligibility_row_eligible_reason", sql`(${t.eligible} and ${t.reason} = 'eligible') or (not ${t.eligible} and ${t.reason} <> 'eligible')`),
    index("eligibility_row_snapshot_idx").on(t.organizationId, t.snapshotId, t.walkingSequence),
    index("eligibility_row_account_idx").on(t.organizationId, t.accountId),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- reading handover (C-08, C-10) ---------- */

/**
 * A closing reading owed when an account changes hands (succession) or holder (change of
 * name): one row per service point and Accounts command, insert-only. The closing reading is
 * linked later by an insert into `handover_closing`; no link means it is still pending.
 */
export const readingHandover = metering.table(
  "reading_handover",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    commandId: uuid("command_id").notNull(),
    reason: text("reason", { enum: ["succession", "change_name"] }).notNull(),
    fromAccountId: uuid("from_account_id").notNull(),
    toAccountId: uuid("to_account_id").notNull(),
    servicePointId: uuid("service_point_id").notNull(),
    meterId: uuid("meter_id").notNull(),
    /** The local date the new account or holder takes over. */
    effectiveDate: date("effective_date", { mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("reading_handover_organization_id_id_unique").on(t.organizationId, t.id),
    unique("reading_handover_command_sp_unique").on(t.organizationId, t.commandId, t.servicePointId),
    tenantPolicy(t.organizationId),
  ],
);

export const handoverClosing = metering.table(
  "handover_closing",
  {
    handoverId: uuid("handover_id").primaryKey(),
    organizationId: organizationId(),
    readingId: uuid("reading_id").notNull(),
    linkedByUserId: uuid("linked_by_user_id"),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "handover_closing_handover_fk", columns: [t.organizationId, t.handoverId], foreignColumns: [readingHandover.organizationId, readingHandover.id] }),
    foreignKey({ name: "handover_closing_reading_fk", columns: [t.organizationId, t.readingId], foreignColumns: [reading.organizationId, reading.id] }),
    tenantPolicy(t.organizationId),
  ],
);

/* ---------- reading disagreements (Phase 9 P4: M-03, M-11) ---------- */

/**
 * A customer's reading that disagrees with the meter reader's, or a customer's dispute of a bill's reading. Insert-only: it
 * names the two readings (the customer's, and the cleared technician or office reading it was compared with) and records why
 * and how urgent it was when it opened. `evidence` is the comparison as it stood then (a record of the decision, not a source of
 * truth: the live view recomputes from the readings). Whether it is open, and how it ended, is its steps (`disagreement_step`).
 */
export const readingDisagreement = metering.table(
  "reading_disagreement",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The reference the customer is given, e.g. RD-7K2M9P. */
    reference: text("reference").notNull(),
    customerReadingId: uuid("customer_reading_id").notNull(),
    staffReadingId: uuid("staff_reading_id").notNull(),
    meterId: uuid("meter_id").notNull(),
    /** Opaque Accounts id, as it was at reading time. */
    accountId: uuid("account_id"),
    reason: text("reason", { enum: DISAGREEMENT_REASONS }).notNull(),
    origin: text("origin", { enum: DISAGREEMENT_ORIGINS }).notNull(),
    priority: text("priority", { enum: DISAGREEMENT_PRIORITIES }).notNull(),
    /** The Billing document the customer disputed, when they did (opaque). */
    billId: uuid("bill_id"),
    evidence: jsonb("evidence").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("reading_disagreement_organization_id_id_unique").on(t.organizationId, t.id),
    unique("reading_disagreement_reference_unique").on(t.organizationId, t.reference),
    unique("reading_disagreement_customer_reading_unique").on(t.organizationId, t.customerReadingId),
    foreignKey({ name: "reading_disagreement_customer_fk", columns: [t.organizationId, t.customerReadingId], foreignColumns: [reading.organizationId, reading.id] }),
    foreignKey({ name: "reading_disagreement_staff_fk", columns: [t.organizationId, t.staffReadingId], foreignColumns: [reading.organizationId, reading.id] }),
    check("reading_disagreement_reason_valid", oneOf(t.reason, DISAGREEMENT_REASONS)),
    check("reading_disagreement_origin_valid", oneOf(t.origin, DISAGREEMENT_ORIGINS)),
    check("reading_disagreement_priority_valid", oneOf(t.priority, DISAGREEMENT_PRIORITIES)),
    index("reading_disagreement_account_idx").on(t.organizationId, t.accountId, t.openedAt),
    tenantPolicy(t.organizationId),
  ],
);

/** What was done to a disagreement, in order. `confirmed_staff` and `accepted_customer` end it (at most one of them); a re-read request does not. */
export const disagreementStep = metering.table(
  "disagreement_step",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: organizationId(),
    disagreementId: uuid("disagreement_id").notNull(),
    kind: text("kind", { enum: DISAGREEMENT_STEP_KINDS }).notNull(),
    /** Mandatory, and the plain reason the customer is told for the two final kinds. */
    reason: text("reason").notNull(),
    /** Null for the system (a bill dispute that agrees is closed by the system). */
    actorUserId: uuid("actor_user_id"),
    /** The corrected reading a customer's acceptance created, when one was needed. */
    resultReadingId: uuid("result_reading_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "disagreement_step_disagreement_fk", columns: [t.organizationId, t.disagreementId], foreignColumns: [readingDisagreement.organizationId, readingDisagreement.id] }),
    check("disagreement_step_kind_valid", oneOf(t.kind, DISAGREEMENT_STEP_KINDS)),
    check("disagreement_step_reason_present", sql`length(btrim(${t.reason})) > 0`),
    uniqueIndex("disagreement_step_final_unique").on(t.organizationId, t.disagreementId).where(sql`${t.kind} in ('confirmed_staff', 'accepted_customer')`),
    index("disagreement_step_case_idx").on(t.organizationId, t.disagreementId, t.seq),
    tenantPolicy(t.organizationId),
  ],
);
