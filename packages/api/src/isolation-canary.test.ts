import { approvalRequest, enqueueEvent, file, job, withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { DATA_QUALITY_RULE_KEYS, MODULE_KEYS } from "@flowless/shared-types";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import superjson from "superjson";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "./kernel/entitlement-store";
import { raiseException } from "./kernel/exception-store";
import { notify } from "./kernel/notification-store";
import { reportPublishProblems } from "./kernel/report-guard";
import { reports } from "./wiring";
import { allocateInvoiceNumber } from "./modules/tariffs";
import { claimHash, newSessionToken } from "./modules/portal/secrets";
import { createCaller } from "./root";
import { addMember, callerFor, callPath, procedures, type Member } from "./test-support";

/** Tenant B's records that A's calls aim at, to prove they never reach them. */
interface Canary {
  scheme: string;
  route: string;
  member: string;
  exception: string;
  approval: string;
  file: string;
  notification: string;
  grant: string;
  /** A job raised, crewed, commented on and submitted through the Work Orders API. */
  workOrder: string;
  crew: string;
  comment: string;
  /** Tenant B's GIS network, built through the GIS API (Phase 2 W3). */
  gis: GisCanary;
  /** Tenant B's customer, account, child account and service point, built through the Accounts API (Phase 3 F1). */
  accounts: AccountsCanary;
  /** Tenant B's category, tariff, charge items and invoice type, built through the Tariffs API (Phase 3 F2). */
  tariffs: TariffsCanary;
  /** Tenant B's invoice and its account (Phase 4 P4-3). */
  billing: { document: string; account: string; cycle: string; case: string; variance: string; pending: string };
  /** Tenant B's API key, webhook endpoint and a delivery with an attempt (Phase 6 K-11). */
  integrations: { key: string; endpoint: string; delivery: string };
  /** Tenant B's payments: one allocated and one unmatched (Phase 6 P6-2). */
  payments: { allocated: string; unmatched: string; run: string; claim: string; statement: string };
  /** Tenant B's message, campaign, template, wallet entry, fallback entry and opt-out (Phase 7 C1). */
  communications: { message: string; campaign: string; fallback: string };
  /** Tenant B's committed import batch with its file, a staged row, an error and a legacy map entry (Phase 8 M1). */
  migration: { batch: string };
  /** Tenant B's portal identity, link, one-time code, claim code, session and branding (Phase 9 P2). */
  portal: { identity: string; claim: string; challenge: string; session: string; claimCode: string; token: string; file: string; complaint: string };
  /** Tenant B's item, store, holder custody, movements, serial unit and its events (Phase 10 N1). */
  inventory: { item: string; store: string; holder: string; movement: string; unit: string; serial: string; serialItem: string; crew: string; consumption: string; jobId: string };
  /** Tenant B's run, task with its events, commitment with installments and events (Phase 10 N4). */
  collections: { run: string; task: string; account: string; commitment: string; request: string; writeOff: string; dispute: string };
  /** Tenant B's DMA and its stored water balance (Phase 11 R-01). */
  nrw: { dma: string; run: string };
  /** Tenant B's meters, installation and readings, through the Metering API (Phase 5 P5-1a). */
  metering: { meter: string; spare: string; servicePoint: string; installation: string; reading: string; flagged: string; attempt: string; snapshot: string; route: string; handover: string; disagreement: string };
}

interface TariffsCanary {
  category: string;
  assignment: string;
  tariff: string;
  tariffVersion: string;
  chargeItem: string;
  chargeCode: string;
  recurringItem: string;
  invoiceType: string;
  invoiceTypeCode: string;
}

interface AccountsCanary {
  customer: string;
  contact: string;
  account: string;
  accountNumber: string;
  child: string;
  servicePoint: string;
  /** A status command on B's account, the checklist tick beside it, and a write-off request (Phase 3 F3a). */
  command: string;
  writeOff: string;
  /** An application with a survey awaiting approval, a relocation under way, and a succession (Phase 3 F3b). */
  application: string;
  surveyApproval: string;
  relocation: string;
  predecessor: string;
  successor: string;
  succeedCommand: string;
}

interface GisCanary {
  valve: { id: string; versionId: string };
  meter: string;
  pipe: { id: string; versionId: string };
  structure: { id: string; versionId: string };
  connection: { id: string; versionId: string };
  dma: { id: string; versionId: string };
  tier: string;
  subnetwork: string;
  conditionLog: string;
  valveLog: string;
  /** An open branch with an edit of B's on it. */
  branch: string;
  /** A GIS job on B's pipe, with the condition log linked to it. */
  leakJob: string;
}

const MARK = "CANARY-B";
/** Where tenant A's own GIS calls draw things. */
const A_HERE = { lat: -1.29, lng: 36.8 };
const A_THERE = { lat: -1.3, lng: 36.8 };
const A_RING = [
  { lat: -1.28, lng: 36.79 },
  { lat: -1.28, lng: 36.81 },
  { lat: -1.3, lng: 36.81 },
];
let t: TestDatabase;
let ownerA: Member;
let ownerB: Member;
let b: Canary;
/** Every identifier in tenant B's rows, and B's organization id. */
let bIdentifiers: Set<string>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Schemas holding tenant tables: the kernel and every module schema. */
const TENANT_SCHEMAS = ["kernel", "gis", "work_orders", "accounts", "tariffs", "billing", "metering", "payments", "communications", "migration", "portal", "inventory", "collections", "nrw"];

async function tenantTables(): Promise<{ schema: string; table: string }[]> {
  const rows = await t.admin.execute<{ table_schema: string; table_name: string }>(sql`
    select table_schema, table_name from information_schema.columns
     where table_schema in (${sql.join(TENANT_SCHEMAS.map((s) => sql`${s}`), sql`, `)}) and column_name = 'organization_id'
     order by table_schema, table_name`);
  return rows.map((r) => ({ schema: r.table_schema, table: r.table_name }));
}

/** Every row of tenant B, as text, table by table: what A must never change or see. */
async function snapshotB(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const { schema, table } of await tenantTables()) {
    const rows = await t.admin.execute<{ row: string }>(
      sql`select row_to_json(x)::text as row from ${sql.identifier(schema)}.${sql.identifier(table)} x where organization_id = ${tenants.b.id}`,
    );
    out[`${schema}.${table}`] = rows.map((r) => r.row).sort();
  }
  return out;
}

async function seedB(): Promise<Canary> {
  const asB = callerFor(t, ownerB);
  const clerkB = await addMember(t, tenants.b.id, "clerk");
  const scheme = await asB.hierarchy.createArea({ level: "scheme", code: "CNB", name: `${MARK} scheme` });
  const zone = await asB.hierarchy.createArea({ level: "zone", code: "CNBZ", name: `${MARK} zone`, parentId: scheme.id });
  const route = await asB.hierarchy.createRoute({ code: "CNB-1", name: `${MARK} route`, areaId: zone.id });
  const dmaArea = await asB.hierarchy.createArea({ level: "dma", code: "CNBD", name: `${MARK} DMA`, parentId: zone.id });
  await asB.access.grant({ userId: clerkB.userId, permission: "settings:manage" });
  await asB.access.setScope({ userId: clerkB.userId, areaIds: [scheme.id], routeIds: [route.id] });
  await asB.access.setPhone({ userId: clerkB.userId, phone: "0712345678" });
  await asB.config.set({ key: "kernel.regional", value: { timeZone: "Africa/Dar_es_Salaam", locale: "sw-TZ" }, expectedVersion: 0, reason: MARK });
  const grant = await asB.support.grant({ engineerEmail: "canary@flowless.example", reason: `${MARK} support ticket`, hours: 2 });
  const team = await asB.workOrders.crews.create({ name: `${MARK} crew` });
  await asB.workOrders.crews.addMember({ crewId: team.id, userId: clerkB.userId });

  const seeded = await withTenant(t.app, tenants.b.id, async (tx) => {
    const exception = await raiseException(tx, tenants.b.id, {
      type: "JOB_FAILURE",
      source: "kernel",
      title: `${MARK} failed job`,
      subject: { kind: "job", ref: randomUUID() },
      areaId: zone.id,
      ownerUserId: clerkB.userId,
    });
    await notify(tx, tenants.b.id, { to: { userId: ownerB.userId }, topic: "test.canary", title: `${MARK} notification` });
    const [approval] = await tx
      .insert(approvalRequest)
      .values({
        organizationId: tenants.b.id,
        kind: "kernel.canary",
        subjectRef: `${MARK}-1`,
        title: `${MARK} rebate`,
        policy: { levels: [{ label: "Anyone", permission: "accounts:read" }], slaHours: 24, escalateTo: null },
        requestedByUserId: clerkB.userId,
        dueAt: new Date(Date.now() + 86_400_000),
      })
      .returning({ id: approvalRequest.id });
    const fileId = randomUUID();
    await tx.insert(file).values({
      id: fileId,
      organizationId: tenants.b.id,
      subjectKind: "dispute",
      subjectId: `${MARK}-1`,
      fileName: `${MARK}.jpg`,
      storageKey: `${tenants.b.id}/dispute/${MARK}-1/${fileId}/x.jpg`,
      mimeType: "image/jpeg",
      sizeBytes: 10,
      status: "uploaded",
      uploadedByUserId: clerkB.userId,
    });
    await enqueueEvent(tx, { organizationId: tenants.b.id, type: "test.canary", payload: { mark: MARK } });
    await tx.insert(job).values({ organizationId: tenants.b.id, type: "kernel.canary", payload: { mark: MARK }, status: "failed" });
    return { exception: exception.id, approval: approval!.id, file: fileId };
  });
  const survey = await asB.workOrders.create({
    title: `${MARK} survey`,
    kind: "survey",
    areaId: dmaArea.id,
    routeId: route.id,
    assigneeId: clerkB.userId,
    crewId: team.id,
    location: { latitude: -6.7924, longitude: 39.2083 },
  });
  const comment = randomUUID();
  await asB.workOrders.comment({ id: comment, workOrderId: survey.id, body: `${MARK} comment` });
  await asB.workOrders.changeSet({ workOrderId: survey.id });
  await asB.workOrders.transition({
    eventId: randomUUID(),
    workOrderId: survey.id,
    action: { type: "submit", outcome: "done", note: MARK, capture: { summary: `${MARK} findings` } },
    position: { latitude: -6.7924, longitude: 39.2083 },
  });
  const gis = await seedNetwork(asB, { dmaAreaId: dmaArea.id, routeId: route.id, userId: clerkB.userId, crewId: team.id });
  const accounts = await seedAccounts(asB, { schemeId: scheme.id, zoneId: zone.id, dmaId: dmaArea.id, routeId: route.id, connectionId: gis.connection.id });
  const tariffs = await seedTariffs(asB);
  const billing = await seedBillingRows();
  const metering = await seedMetering(asB, accounts.servicePoint, accounts.account, route.id);
  const payments = await seedPayments(billing.account);
  const integrations = await seedIntegrations(asB);
  const communications = await seedCommunications();
  const migration = await seedMigration();
  const portal = await seedPortal(accounts.customer, billing.account, payments.allocated);
  const inventory = await seedInventory();
  const collections = await seedCollections();
  const nrw = await seedNrw();
  const [notification] = await asB.notifications.list();
  return {
    scheme: scheme.id,
    route: route.id,
    member: clerkB.userId,
    grant: grant.id,
    notification: notification!.id,
    workOrder: survey.id,
    crew: team.id,
    comment,
    gis,
    accounts,
    tariffs,
    billing,
    metering,
    payments,
    communications,
    migration,
    portal,
    inventory,
    collections,
    nrw,
    integrations,
    ...seeded,
  };
}

/** Tenant B's DMA and one stored water balance (Phase 11 R-01). */
async function seedNrw(): Promise<Canary["nrw"]> {
  const org = tenants.b.id;
  const [dma, run] = [randomUUID(), randomUUID()];
  await t.admin.execute(sql`insert into kernel.area (id, organization_id, level, code, name) values (${dma}, ${org}, 'dma', ${`NRW-${dma.slice(0, 6)}`}, ${`${MARK} dma`})`);
  await t.admin.execute(sql`insert into nrw.balance_run (id, organization_id, dma_id, window_from, window_to, trigger, inputs_hash, engine_version, system_input_inlet, system_input_outlet, net_input, billed_metered_actual, billed_estimated, billed_assumed, billed_authorised_total, nrw_volume, nrw_percent, coverage_share, accounts_total, accounts_with_actual_span, accounts_assumed, status, flags, inputs) values (${run}, ${org}, ${dma}, '2025-01-01', '2025-01-31', 'manual', 'canary', 2, 100, 0, 100, 60, 0, 0, 60, 40, 40, 1, 3, 3, 0, 'ok', '[]'::jsonb, ${JSON.stringify({ note: `${MARK} inputs` })}::jsonb)`);
  await t.admin.execute(sql`insert into nrw.loss_component (organization_id, balance_run_id, code, category, volume, status, source, detail) values (${org}, ${run}, 'real_losses', 'real', 40, 'estimated', ${`${MARK} source`}, ${JSON.stringify({ note: `${MARK} detail` })}::jsonb)`);
  return { dma, run };
}

/** Tenant B's collections rows: one of every table (Phase 10 N4). */
async function seedCollections(): Promise<Canary["collections"]> {
  const org = tenants.b.id;
  const [run, task, account, commitment, request, writeOff, dispute] = Array.from({ length: 7 }, () => randomUUID());
  await t.admin.execute(sql`insert into collections.collection_run (id, organization_id, as_of, trigger, summary) values (${run}, ${org}, '2025-01-01', 'manual', '{}'::jsonb)`);
  await t.admin.execute(sql`insert into collections.collection_task (id, organization_id, account_id, stage_key, stage_name, action, overdue_amount, days_overdue, oldest_due_on, run_id) values (${task}, ${org}, ${account}, 'canary', ${`${MARK} stage`}, 'collector_task', 5000, 30, '2024-12-01', ${run})`);
  await t.admin.execute(sql`insert into collections.collection_task_event (organization_id, task_id, kind, to_status, source) values (${org}, ${task}, 'created', 'open', 'system')`);
  await t.admin.execute(sql`insert into collections.commitment (id, organization_id, account_id, kind, total, currency, starts_on, note, source) values (${commitment}, ${org}, ${account}, 'single_promise', 5000, 'KES', '2025-01-01', ${`${MARK} promise`}, 'api')`);
  await t.admin.execute(sql`insert into collections.commitment_installment (organization_id, commitment_id, no, due_on, amount) values (${org}, ${commitment}, 1, '2025-02-01', 5000)`);
  await t.admin.execute(sql`insert into collections.commitment_event (organization_id, commitment_id, kind, source) values (${org}, ${commitment}, 'created', 'api')`);
  await t.admin.execute(sql`insert into collections.service_request (id, organization_id, kind, mode, account_id, task_id, reason, requested_by_user_id) values (${request}, ${org}, 'disconnection', 'office', ${account}, ${task}, ${`${MARK} office`}, ${randomUUID()})`);
  await t.admin.execute(sql`insert into collections.write_off_request (id, organization_id, kind, account_id, amount, reason_code, note, approval_id, requested_by_user_id) values (${writeOff}, ${org}, 'write_off', ${account}, 5000, 'UNCOLLECTABLE', ${`${MARK} write-off`}, ${randomUUID()}, ${randomUUID()})`);
  await t.admin.execute(sql`insert into collections.write_off_event (organization_id, request_id, kind) values (${org}, ${writeOff}, 'requested')`);
  await t.admin.execute(sql`insert into collections.dispute_case (id, organization_id, reference, account_id, subject_key, summary, origin, opened_by_user_id) values (${dispute}, ${org}, 'DP-CANARY', ${account}, 'account', ${`${MARK} dispute`}, 'staff', ${randomUUID()})`);
  await t.admin.execute(sql`insert into collections.dispute_event (organization_id, dispute_id, kind, to_status, source) values (${org}, ${dispute}, 'opened', 'open', 'api')`);
  return { run: run!, task: task!, account: account!, commitment: commitment!, request: request!, writeOff: writeOff!, dispute: dispute! };
}

/** Tenant B's inventory rows: one of every table (Phase 10 N1), with stock in a store and in a crew's custody and a serial unit with a trail. */
async function seedInventory(): Promise<Canary["inventory"]> {
  const org = tenants.b.id;
  const [item, serialItem, store, holder, movement, unit, crew] = Array.from({ length: 7 }, () => randomUUID());
  const serialNo = `${MARK}-SN-1`;
  await t.admin.execute(sql`insert into inventory.item (id, organization_id, code, name, kind, unit, reorder_level) values (${item}, ${org}, 'CNB-ITEM', ${`${MARK} item`}, 'consumable', 'drum', 1)`);
  await t.admin.execute(sql`insert into inventory.item (id, organization_id, code, name, kind, tracking, meter_model, unit) values (${serialItem}, ${org}, 'CNB-METER', ${`${MARK} meter`}, 'fitting', 'serial', true, 'each')`);
  await t.admin.execute(sql`insert into inventory.location (id, organization_id, kind, code, name) values (${store}, ${org}, 'store', 'CNB-ST', ${`${MARK} store`})`);
  await t.admin.execute(sql`insert into inventory.location (id, organization_id, kind, holder_kind, holder_id) values (${holder}, ${org}, 'holder', 'crew', ${crew})`);
  await t.admin.execute(sql`insert into inventory.stock_movement (id, organization_id, kind, item_id, quantity, unit_cost, line_value, to_location_id, source, fingerprint) values (${movement}, ${org}, 'receipt', ${item}, 5, 1000, 5000, ${store}, 'api', 'f')`);
  await t.admin.execute(sql`insert into inventory.stock_movement (organization_id, kind, item_id, quantity, line_value, from_location_id, to_location_id, work_order_id, source, fingerprint) values (${org}, 'issue', ${item}, 2, 2000, ${store}, ${holder}, ${randomUUID()}, 'api', 'g')`);
  await t.admin.execute(sql`insert into inventory.serial_unit (id, organization_id, item_id, serial, unit_cost) values (${unit}, ${org}, ${serialItem}, ${serialNo}, 4500)`);
  await t.admin.execute(sql`insert into inventory.serial_event (organization_id, serial_unit_id, kind, to_status, to_location_id, source, fingerprint) values (${org}, ${unit}, 'register', 'in_store', ${store}, 'api', 'f')`);
  // I-05: a consumption on a job and its charge decision.
  const consumption = randomUUID();
  const jobId = randomUUID();
  await t.admin.execute(sql`insert into inventory.stock_movement (id, organization_id, kind, item_id, quantity, line_value, from_location_id, work_order_id, source, fingerprint) values (${consumption}, ${org}, 'consumption', ${item}, 1, 1000, ${holder}, ${jobId}, 'api', 'h')`);
  await t.admin.execute(sql`insert into inventory.material_charge (organization_id, movement_id, item_id, work_order_id, status, reason_code, quantity) values (${org}, ${consumption}, ${item}, ${jobId}, 'skipped', 'not_billable', 1)`);
  return { item: item!, serialItem: serialItem!, store: store!, holder: holder!, movement: movement!, unit: unit!, serial: serialNo, crew: crew!, consumption, jobId };
}

/** Tenant B's key, endpoint, a test delivery and one logged attempt (K-11), through the integrations API. */
async function seedIntegrations(asB: ReturnType<typeof callerFor>): Promise<{ key: string; endpoint: string; delivery: string }> {
  const { key } = await asB.integrations.apiKeys.create({ name: `${MARK} key`, permissions: ["accounts:read"] });
  const { endpoint } = await asB.integrations.webhooks.create({ url: "https://example.com/canary-b", description: `${MARK} hook`, eventTypes: ["payments.payment_recorded"] });
  const { deliveryId } = await asB.integrations.webhooks.test({ id: endpoint.id });
  await t.admin.execute(sql`insert into kernel.webhook_attempt (organization_id, delivery_id, attempt_no, duration_ms, outcome, status_code, error)
    values (${tenants.b.id}, ${deliveryId}, 1, 12, 'http_error', 500, ${`${MARK} attempt`})`);
  return { key: key.id, endpoint: endpoint.id, delivery: deliveryId };
}

/** Tenant B's payment events with their state logs, written as the owner role. */
async function seedPayments(accountId: string): Promise<{ allocated: string; unmatched: string; run: string; claim: string; statement: string }> {
  const org = tenants.b.id;
  const allocated = randomUUID();
  const unmatched = randomUUID();
  const txId = randomUUID();
  // The ledger transaction id is opaque to Payments (no foreign key); the posting itself is covered by Billing's rows.
  await t.admin.execute(sql`insert into payments.payment_event (id, organization_id, channel, provider_reference, amount, currency, account_reference, payer_name, payload, occurred_at)
    values (${allocated}, ${org}, 'mpesa_c2b', ${`${MARK}-REF1`}, 100, 'KES', '1001', ${`${MARK} payer`}, ${JSON.stringify({ mark: MARK })}::jsonb, now()),
           (${unmatched}, ${org}, 'bank', ${`${MARK}-REF2`}, 250, 'KES', 'NOPE', ${`${MARK} other`}, '{}'::jsonb, now())`);
  await t.admin.execute(sql`insert into payments.payment_transition (organization_id, payment_event_id, step, from_state, to_state, account_id, transaction_id, source) values
    (${org}, ${allocated}, 1, null, 'received', null, null, 'system'),
    (${org}, ${allocated}, 2, 'received', 'matched', ${accountId}, null, 'system'),
    (${org}, ${allocated}, 3, 'matched', 'allocated', ${accountId}, ${txId}, 'system'),
    (${org}, ${unmatched}, 1, null, 'received', null, null, 'system'),
    (${org}, ${unmatched}, 2, 'received', 'unmatched', null, null, 'system')`);
  // P6-3: B's receipt and its counter.
  await t.admin.execute(sql`insert into payments.receipt_counter (organization_id, next_value) values (${org}, 2)`);
  await t.admin.execute(sql`insert into payments.payment_receipt (organization_id, payment_event_id, number, sequence, account_id, amount, currency) values (${org}, ${allocated}, 'RCT-000001', 1, ${accountId}, 100, 'KES')`);
  // P6-4: B's provider credentials (a sealed blob A could never open, masks naming the mark), a stored callback and its result.
  const inboxId = randomUUID();
  await t.admin.execute(sql`insert into payments.provider_credential (organization_id, provider, version, ciphertext, masked, reason)
    values (${org}, 'mpesa', 1, 'v1.00000000.AAAA.AAAA.AAAA', ${JSON.stringify({ shortcode: `${MARK}-paybill` })}::jsonb, ${`${MARK} credentials`})`);
  await t.admin.execute(sql`insert into payments.callback_inbox (id, organization_id, provider, kind, dedupe_key, raw_body)
    values (${inboxId}, ${org}, 'mpesa', 'confirmation', ${`${MARK}-c2b`}, ${JSON.stringify({ mark: MARK })})`);
  await t.admin.execute(sql`insert into payments.callback_result (organization_id, inbox_id, outcome, payment_event_id) values (${org}, ${inboxId}, 'processed', ${allocated})`);
  // P6-6: B's reconciliation run, an item naming the mark, and an acceptance.
  const runId = randomUUID();
  await t.admin.execute(sql`insert into payments.reconciliation_run (id, organization_id, day, run_no, trigger, time_zone, flowless_total, ledger_total, summary, started_at)
    values (${runId}, ${org}, current_date, 1, 'manual', 'Africa/Nairobi', 100, 100, ${JSON.stringify({ counts: { amount_mismatch: 1 }, mark: MARK })}::jsonb, now())`);
  await t.admin.execute(sql`insert into payments.reconciliation_item (organization_id, run_id, day, key, kind, channel, provider_reference, payment_event_id, difference, detail)
    values (${org}, ${runId}, current_date, ${`amount_mismatch:mpesa_c2b:${MARK}-REF1`}, 'amount_mismatch', 'mpesa_c2b', ${`${MARK}-REF1`}, ${allocated}, -5, ${JSON.stringify({ mark: MARK })}::jsonb)`);
  await t.admin.execute(sql`insert into payments.reconciliation_resolution (organization_id, day, item_key, kind, reason, actor_user_id)
    values (${org}, current_date - 1, ${`fees:mpesa_c2b:${MARK}-REF0`}, 'fees', ${`${MARK} accepted`}, ${randomUUID()})`);
  // P6-5: an alias of B's payment, a committed statement batch with a row and its outcome, and an open and a resolved claim.
  const statement = randomUUID();
  const claim = randomUUID();
  const closedClaim = randomUUID();
  await t.admin.execute(sql`insert into payments.payment_alias (organization_id, payment_event_id, reference) values (${org}, ${allocated}, ${`${MARK}-RECEIPT`})`);
  await t.admin.execute(sql`insert into payments.statement_batch (id, organization_id, file_id, file_name, channel, format, row_count, valid_count, error_count, skipped_count, created_by_user_id)
    values (${statement}, ${org}, ${randomUUID()}, ${`${MARK}.csv`}, 'bank', '{}'::jsonb, 1, 1, 0, 0, ${randomUUID()})`);
  await t.admin.execute(sql`insert into payments.statement_row (organization_id, batch_id, row_number, raw, reference, amount, currency, occurred_at, account_reference)
    values (${org}, ${statement}, 2, ${`${MARK},100`}, ${`${MARK}-REF1`}, 100, 'KES', now(), '1001')`);
  await t.admin.execute(sql`insert into payments.statement_row_outcome (organization_id, batch_id, row_number, outcome, payment_event_id) values (${org}, ${statement}, 2, 'duplicate', ${allocated})`);
  await t.admin.execute(sql`insert into payments.statement_commit (organization_id, batch_id, committed_by_user_id) values (${org}, ${statement}, ${randomUUID()})`);
  await t.admin.execute(sql`insert into payments.payment_claim (id, organization_id, transaction_code, account_number, account_id, source, note)
    values (${claim}, ${org}, ${`${MARK}-REF2`}, '1001', ${accountId}, 'web', ${`${MARK} claim`}), (${closedClaim}, ${org}, ${`${MARK}-OLD`}, '1001', ${accountId}, 'web', '')`);
  await t.admin.execute(sql`insert into payments.payment_claim_resolution (organization_id, claim_id, outcome, reason) values (${org}, ${closedClaim}, 'rejected', ${`${MARK} closed`})`);
  return { allocated, unmatched, run: runId, claim, statement };
}

/** Tenant B's Communications rows: one of every table (Phase 7 C1). */
async function seedCommunications(): Promise<{ message: string; campaign: string; fallback: string }> {
  const org = tenants.b.id;
  const message = randomUUID();
  const campaign = randomUUID();
  const fallback = randomUUID();
  await t.admin.execute(sql`insert into communications.template (organization_id, key, language, channel, body) values (${org}, 'canary.hello', 'en', 'sms', ${`${MARK} template`})`);
  await t.admin.execute(sql`insert into communications.template_version (organization_id, template_id, version, body, purpose, active) select organization_id, id, version, body, purpose, active from communications.template where organization_id = ${org} and key = 'canary.hello'`);
  await t.admin.execute(sql`insert into communications.campaign (id, organization_id, name, template_key, channel) values (${campaign}, ${org}, ${`${MARK} campaign`}, 'canary.hello', 'sms')`);
  await t.admin.execute(sql`insert into communications.message (id, organization_id, channel, purpose, subject_type, subject_ref, campaign_id, recipient, template_key, language, body)
    values (${message}, ${org}, 'sms', 'campaign', 'account', ${`${MARK}-subject`}, ${campaign}, '254700000001', 'canary.hello', 'en', ${`${MARK} body`})`);
  await t.admin.execute(sql`insert into communications.campaign_member (organization_id, campaign_id, account_id, subject_ref, label) values (${org}, ${campaign}, ${randomUUID()}, ${`${MARK}-subject`}, ${`${MARK} member`})`);
  await t.admin.execute(sql`insert into communications.reminder_fee (organization_id, message_id, account_id, amount, currency, mode) values (${org}, ${message}, ${randomUUID()}, 50, 'KES', 'confirmed_delivery')`);
  await t.admin.execute(sql`insert into communications.provider_receipt (organization_id, message_id, provider, outcome, payload, dedupe_key) values (${org}, ${message}, 'canary', 'accepted', ${JSON.stringify({ mark: MARK })}::jsonb, ${`${MARK}-r1`})`);
  await t.admin.execute(sql`insert into communications.wallet_ledger (organization_id, kind, amount, currency, reference, note) values (${org}, 'top_up', 5000, 'KES', ${`${MARK}-topup`}, ${`${MARK} top-up`})`);
  await t.admin.execute(sql`insert into communications.fallback_queue (id, organization_id, subject_type, subject_ref, purpose, reason, route, detail) values (${fallback}, ${org}, 'account', ${`${MARK}-fb`}, 'campaign', 'no_phone', 'print', ${`${MARK} fallback`})`);
  await t.admin.execute(sql`insert into communications.opt_out (organization_id, channel, address, reason) values (${org}, 'sms', '254700000002', ${`${MARK} opt-out`})`);
  await t.admin.execute(sql`insert into communications.provider_credential (organization_id, provider, version, ciphertext, masked) values (${org}, 'fake', 1, ${`${MARK}-sealed`}, ${JSON.stringify({ mark: MARK })}::jsonb)`);
  await t.admin.execute(sql`insert into communications.callback_inbox (organization_id, provider, kind, dedupe_key, raw_body) values (${org}, 'fake', 'delivery', ${`${MARK}-cb`}, ${`${MARK} body`})`);
  return { message, campaign, fallback };
}

/** The claim code of tenant B's portal seed, in clear: the customer canary types it into tenant A's portal. */
const B_CLAIM_CODE = "BBBBB-BBBBB";

/** Tenant B's portal rows: one of every table (Phase 9 P2), including a live session whose token the customer canary replays. */
async function seedPortal(customer: string, account: string, paymentEvent: string): Promise<{ identity: string; claim: string; challenge: string; session: string; claimCode: string; token: string; file: string; complaint: string }> {
  const org = tenants.b.id;
  const identity = randomUUID();
  const claim = randomUUID();
  const challenge = randomUUID();
  const session = randomUUID();
  const { token, hash } = newSessionToken(org);
  await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${org}, '254700000777', now())`);
  await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via, claim_code_id) values (${org}, ${identity}, ${customer}, 'claim_code', ${claim})`);
  await t.admin.execute(sql`insert into portal.otp_challenge (id, organization_id, phone, code_hash, max_attempts, deliverable, expires_at) values (${challenge}, ${org}, '254700000777', ${"ab".repeat(32)}, 5, true, now() + interval '10 minutes')`);
  await t.admin.execute(sql`insert into portal.claim_code (id, organization_id, customer_id, code_hash, reason, expires_at, created_by_user_id) values (${claim}, ${org}, ${customer}, ${claimHash(B_CLAIM_CODE)}, 'no_phone', now() + interval '1 day', ${randomUUID()})`);
  await t.admin.execute(sql`insert into portal.portal_session (id, organization_id, identity_id, token_hash, expires_at) values (${session}, ${org}, ${identity}, ${hash}, now() + interval '1 day')`);
  await t.admin.execute(sql`insert into portal.branding (organization_id, display_name) values (${org}, ${`${MARK} branding`})`);
  await t.admin.execute(sql`insert into portal.rate_event (organization_id, kind, key_hash) values (${org}, 'otp_request', ${"cd".repeat(32)})`);
  await t.admin.execute(sql`insert into portal.payment_request (organization_id, identity_id, account_id, idempotency_key, amount, currency, payment_event_id) values (${org}, ${identity}, ${account}, ${`${MARK}-key`}, 1000, 'KES', ${paymentEvent})`);
  // Phase 9 P4: a reading the identity sent, a complaint with its timeline, and a photo.
  const file = randomUUID();
  const complaint = randomUUID();
  await t.admin.execute(sql`insert into portal.reading_submission (organization_id, reading_id, identity_id, account_id) values (${org}, ${randomUUID()}, ${identity}, ${account})`);
  await t.admin.execute(sql`insert into portal.complaint (id, organization_id, reference, identity_id, customer_id, account_id, category, body, fingerprint) values (${complaint}, ${org}, 'CP-BBBBBB', ${identity}, ${customer}, ${account}, 'leak', ${`${MARK} complaint`}, 'f')`);
  await t.admin.execute(sql`insert into portal.complaint_event (organization_id, complaint_id, kind, actor_kind, actor_ref, body) values (${org}, ${complaint}, 'created', 'customer', ${identity}, ${`${MARK} complaint`})`);
  await t.admin.execute(sql`insert into kernel.file (id, organization_id, subject_kind, subject_id, file_name, storage_key, mime_type, size_bytes, status, uploaded_by_user_id) values (${file}, ${org}, 'portal_upload', ${identity}, 'dial.jpg', ${`${org}/portal_upload/${identity}/${file}/dial.jpg`}, 'image/jpeg', 100, 'uploaded', ${identity})`);
  return { identity, claim, challenge, session, claimCode: B_CLAIM_CODE, token, file, complaint };
}

/** Tenant B's Migration rows: one of every table (Phase 8 M1). */
async function seedMigration(): Promise<{ batch: string }> {
  const org = tenants.b.id;
  const batch = randomUUID();
  const file = randomUUID();
  const row = randomUUID();
  await t.admin.execute(sql`insert into migration.import_batch (id, organization_id, name, tier, status, created_by_user_id) values (${batch}, ${org}, ${`${MARK} batch`}, 'A', 'committed', ${randomUUID()})`);
  await t.admin.execute(sql`insert into migration.import_file (id, organization_id, batch_id, file_id, file_name, entity, part, headers, row_count) values (${file}, ${org}, ${batch}, ${randomUUID()}, ${`${MARK}.csv`}, 'customers', 1, ${JSON.stringify([`${MARK}-header`])}::jsonb, 1)`);
  await t.admin.execute(sql`insert into migration.staged_row (id, organization_id, batch_id, import_file_id, entity, row_number, source_row, legacy_id, raw, status, flowless_id) values (${row}, ${org}, ${batch}, ${file}, 'customers', 1, 2, ${`${MARK}-legacy`}, ${JSON.stringify({ mark: MARK })}::jsonb, 'committed', ${randomUUID()})`);
  await t.admin.execute(sql`insert into migration.import_error (organization_id, batch_id, entity, staged_row_id, row_number, source_row, legacy_id, message, run, stage) values (${org}, ${batch}, 'customers', ${row}, 1, 2, ${`${MARK}-legacy`}, ${`${MARK} problem`}, 0, 'validate')`);
  await t.admin.execute(sql`insert into migration.legacy_map (organization_id, entity, legacy_id, flowless_id, batch_id) values (${org}, 'customers', ${`${MARK}-legacy`}, ${randomUUID()}, ${batch})`);
  await t.admin.execute(sql`insert into migration.account_signoff (organization_id, account_id, batch_id, status, computed_closing, legacy_closing, signed_off_by_user_id) values (${org}, ${randomUUID()}, ${batch}, 'reconciled', 70, 70, ${randomUUID()})`);
  await t.admin.execute(sql`insert into migration.legacy_comparison (organization_id, batch_id, legacy_id, account_legacy_id, period, legacy_units, legacy_billed, legacy_closing, legacy_invoice_count) values (${org}, ${batch}, ${`${MARK}-cmp`}, ${`${MARK}-acct`}, '2026-01', 12, 4321, 9999, 1)`);
  return { batch };
}

/** Tenant B's meters, an installation and readings (one flagged, so it also holds an exception), through the Metering API. */
async function seedMetering(asB: ReturnType<typeof callerFor>, servicePointId: string, accountId: string, routeId: string) {
  const { meter } = await asB.metering.meters.register({ serial: `${MARK}-M1`, model: "DN15", dialDigits: 5 });
  const { meter: spare } = await asB.metering.meters.register({ serial: `${MARK}-M2`, dialDigits: 5 });
  const installed = await asB.metering.installations.install({ meterId: meter.id, servicePointId, installedAt: new Date("2026-01-01T08:00:00Z"), initialReading: { value: 10 } });
  const { reading } = await asB.metering.readings.record({ meterId: meter.id, value: 25, readAt: new Date("2026-02-01T08:00:00Z"), source: "technician", latitude: -1.2, longitude: 36.8 });
  const { reading: flagged } = await asB.metering.readings.record({ meterId: meter.id, value: 0, readAt: new Date("2026-03-01T08:00:00Z"), source: "office", note: `${MARK} zero` });
  const { attempt } = await asB.metering.attempts.record({ servicePointId, outcome: "locked_premises", tags: [`${MARK}-tag`], note: `${MARK} locked`, attemptedAt: new Date("2026-04-02T08:00:00Z"), cycleDate: "2026-04-30" });
  const { snapshot } = await asB.metering.snapshots.take({ routeId, cycleDate: "2026-04-30" });
  // A handover is opened through Accounts' port; the canary writes the row directly as the owner role.
  const handover = randomUUID();
  await t.admin.execute(sql`insert into metering.reading_handover (id, organization_id, command_id, reason, from_account_id, to_account_id, service_point_id, meter_id, effective_date)
    values (${handover}, ${tenants.b.id}, ${randomUUID()}, 'change_name', ${accountId}, ${accountId}, ${servicePointId}, ${meter.id}, '2026-04-02')`);
  await t.admin.execute(sql`insert into metering.handover_closing (handover_id, organization_id, reading_id) values (${handover}, ${tenants.b.id}, ${reading.id})`);
  // Phase 9 P4: a customer's reading lower than the technician's the same month opens a disagreement; one step is recorded on it.
  const { reading: customerReading } = await asB.metering.readings.record({ meterId: meter.id, value: 12, readAt: new Date("2026-02-02T08:00:00Z"), source: "customer" });
  const [opened] = await t.admin.execute<{ id: string }>(sql`select id from metering.reading_disagreement where customer_reading_id = ${customerReading.id}`);
  await asB.metering.disagreements.requestReread({ id: opened!.id, reason: `${MARK} please read again` });
  return { meter: meter.id, spare: spare.id, servicePoint: servicePointId, installation: installed.installationId, reading: reading.id, flagged: flagged.id, attempt: attempt.id, snapshot: snapshot.id, route: routeId, handover, disagreement: opened!.id };
}

/**
 * Tenant B's sub-ledger rows (Phase 4 P4-2). The Billing module has no procedures yet, so the
 * rows are written directly (as the owner role); the canary then proves A never sees or
 * changes them. Replace with API calls when `modules/billing` lands.
 */
async function seedBillingRows(): Promise<{ document: string; account: string; cycle: string; case: string; variance: string; pending: string }> {
  const org = tenants.b.id;
  const doc = randomUUID();
  const variance = randomUUID();
  const txId = randomUUID();
  const account = randomUUID();
  const cycle = randomUUID();
  const outcome = randomUUID();
  const revenueCase = randomUUID();
  await t.admin.transaction(async (tx) => {
    await tx.execute(sql`insert into billing.document (id, organization_id, kind, invoice_type_id, number, number_sequence, account_id, currency, total, line_count, issued_on, idempotency_key)
      values (${doc}, ${org}, 'invoice', ${randomUUID()}, ${`${MARK}-INV-1`}, 1, ${account}, 'KES', 645, 2, '2026-10-31', ${`${MARK}-doc`})`);
    await tx.execute(sql`insert into billing.document_line (organization_id, document_id, position, line_type, description, amount, service_from, service_to, tariff_version_id)
      values (${org}, ${doc}, 0, 'consumption', ${`${MARK} water`}, 495, '2026-10-01', '2026-10-31', ${randomUUID()})`);
    await tx.execute(sql`insert into billing.document_line (organization_id, document_id, position, line_type, description, amount, charge_item_amount_id)
      values (${org}, ${doc}, 1, 'standing', ${`${MARK} standing`}, 150, ${randomUUID()})`);
    await tx.execute(sql`insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, document_id, idempotency_key)
      values (${txId}, ${org}, 'charge', 'KES', 2, '2026-10-31', ${doc}, ${`${MARK}-tx`})`);
    await tx.execute(sql`insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      values (${org}, ${txId}, 0, 'KES', 'debit', 645, 'receivable', ${account}), (${org}, ${txId}, 1, 'KES', 'credit', 645, 'revenue', ${account})`);
    // A payment (Phase 6 P6-1): its ledger transaction and one allocation to the invoice.
    const payTx = randomUUID();
    await tx.execute(sql`insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, idempotency_key)
      values (${payTx}, ${org}, 'payment', 'KES', 2, '2026-10-31', ${`${MARK}-pay`})`);
    await tx.execute(sql`insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      values (${org}, ${payTx}, 0, 'KES', 'debit', 100, 'cash_clearing', ${account}), (${org}, ${payTx}, 1, 'KES', 'credit', 100, 'receivable', ${account})`);
    await tx.execute(sql`insert into billing.payment_allocation (organization_id, payment_event_id, transaction_id, account_id, kind, document_id, currency, amount)
      values (${org}, ${randomUUID()}, ${payTx}, ${account}, 'invoice', ${doc}, 'KES', 100)`);
    // Imported legacy figures (Phase 8 M4): an opening balance with its reversal-free posting and a typed adjustment.
    const openTx = randomUUID();
    await tx.execute(sql`insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, source, idempotency_key)
      values (${openTx}, ${org}, 'opening_balance', 'KES', 2, '2023-12-31', 'migration', ${`${MARK}-open`})`);
    await tx.execute(sql`insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
      values (${org}, ${openTx}, 0, 'KES', 'debit', 70, 'receivable', ${account}), (${org}, ${openTx}, 1, 'KES', 'credit', 70, 'opening_clearing', ${account})`);
    await tx.execute(sql`insert into billing.legacy_balance (organization_id, account_id, transaction_id, currency, amount, opening_date, cutover_date, legacy_id, batch_id)
      values (${org}, ${account}, ${openTx}, 'KES', 70, '2023-12-31', '2024-06-30', ${`${MARK}-ob`}, ${randomUUID()})`);
    await tx.execute(sql`insert into billing.legacy_adjustment (organization_id, account_id, transaction_id, adjustment_type, reason_source, currency, amount, effective_on, legacy_id, batch_id)
      values (${org}, ${account}, ${openTx}, 'write_off', 'unknown', 'KES', -70, '2024-04-02', ${`${MARK}-adj`}, ${randomUUID()})`);
    await tx.execute(sql`insert into billing.legacy_variance (id, organization_id, account_id, transaction_id, currency, amount, computed_before, legacy_closing, cutover_date, reason, accepted_by_user_id)
      values (${variance}, ${org}, ${account}, ${openTx}, 'KES', 5, 65, 70, '2024-06-30', ${`${MARK} variance reason`}, ${randomUUID()})`);
    // A billing cycle (Phase 5 P5-3) with its log, one account, an outcome and a review.
    await tx.execute(sql`insert into billing.cycle (id, organization_id, period, cycle_date, route_id) values (${cycle}, ${org}, '2026-10', '2026-10-31', ${randomUUID()})`);
    await tx.execute(sql`insert into billing.cycle_event (organization_id, cycle_id, seq, from_state, to_state, kind) values (${org}, ${cycle}, 1, null, 'open', 'open')`);
    await tx.execute(sql`insert into billing.cycle_account (organization_id, cycle_id, account_id, expected, reason) values (${org}, ${cycle}, ${account}, true, 'eligible')`);
    await tx.execute(sql`insert into billing.cycle_outcome (id, organization_id, cycle_id, account_id, outcome, document_id, amount) values (${outcome}, ${org}, ${cycle}, ${account}, 'billed', ${doc}, 645)`);
    await tx.execute(sql`insert into billing.cycle_review (organization_id, cycle_id, account_id, outcome_id, decision, basis) values (${org}, ${cycle}, ${account}, ${outcome}, 'approve', 'bulk')`);
    // A revenue-protection case (Phase 5 P5-5): opened, then evidence.
    await tx.execute(sql`insert into billing.revenue_case (id, organization_id, case_id, event, kind, account_id, title, detail) values (${revenueCase}, ${org}, ${revenueCase}, 'opened', 'illegal_consumption', ${account}, ${`${MARK} case`}, ${`${MARK} detail`})`);
    await tx.execute(sql`insert into billing.revenue_case (organization_id, case_id, event, kind, account_id, detail) values (${org}, ${revenueCase}, 'evidence', 'illegal_consumption', ${account}, ${`${MARK} evidence`})`);
  });
  const pending = randomUUID();
  await t.admin.execute(
    sql`insert into billing.final_bill_pending (id, pending_id, organization_id, event, account_id, disconnection_event_id, period, reason, detail) values (${pending}, ${pending}, ${org}, 'pending', ${account}, ${randomUUID()}, '2026-01', 'review_mode', ${`${MARK} pending`})`,
  );
  return { document: doc, account, cycle, case: revenueCase, variance, pending };
}

/**
 * Tenant B's Accounts records, through the Accounts API: a customer with a phone and an email,
 * an account and a child of it (which also fill the counter), and a service point placed in
 * B's hierarchy and linked to B's GIS connection.
 */
async function seedAccounts(
  asB: ReturnType<typeof callerFor>,
  at: { schemeId: string; zoneId: string; dmaId: string; routeId: string; connectionId: string },
): Promise<AccountsCanary> {
  const customer = await asB.accounts.customers.create({
    type: "person",
    name: `${MARK} customer`,
    nationalId: "CANARYID1",
    contacts: [
      { channel: "phone", value: "0733 999 888" },
      { channel: "email", value: "canary-b@example.test" },
    ],
  });
  const account = await asB.accounts.create({ customerId: customer.id });
  const child = await asB.accounts.create({ customerId: customer.id, parentAccountId: account.id });
  const servicePoint = await asB.accounts.servicePoints.create({
    accountId: account.id,
    address: `${MARK} plot`,
    location: { lat: -6.7924, lng: 39.2083 },
    schemeId: at.schemeId,
    zoneId: at.zoneId,
    dmaId: at.dmaId,
    routeId: at.routeId,
    gisConnectionId: at.connectionId,
  });
  // The lifecycle (F3a): a command with its client-minted id, a checklist tick, and a write-off request.
  const command = randomUUID();
  await asB.accounts.markPendingPayment({ id: command, accountId: account.id, reason: `${MARK} invoice issued`, note: `${MARK} note` });
  await asB.accounts.activation.tick({ accountId: account.id, gateKey: "meter_installed", note: `${MARK} receipt` });
  // B has Billing, so a write-off needs a balance owing: post a charge for the child directly (as the importer would).
  const owingTx = randomUUID();
  await t.admin.execute(sql`with h as (
      insert into billing.ledger_transaction (id, organization_id, entry_type, currency, entry_count, effective_on, idempotency_key)
      values (${owingTx}, ${tenants.b.id}, 'charge', 'KES', 2, '2026-10-31', ${`${MARK}-owing`}) returning id)
    insert into billing.ledger_entry (organization_id, transaction_id, line_no, currency, side, amount, ledger_account, account_id)
    select ${tenants.b.id}, h.id, v.n, 'KES', v.side, 55000, v.acct, ${child.id}::uuid
      from h, (values (0, 'debit', 'receivable'), (1, 'credit', 'revenue')) as v(n, side, acct)`);
  const writeOff = await asB.accounts.requestWriteOff({ accountId: child.id, amount: 55_000n, reasonCode: "OTHER", note: `${MARK} write-off` });
  // Applications, relocation and succession (F3b): an application with a survey waiting for approval, a relocation under way, and an account succeeded.
  const place = { schemeId: at.schemeId, zoneId: at.zoneId, dmaId: at.dmaId, routeId: at.routeId };
  const applied = await asB.accounts.applications.create({
    newCustomer: { type: "person", name: `${MARK} applicant`, contacts: [{ channel: "phone", value: "0711 000 999" }] },
    address: `${MARK} application plot`,
    location: { lat: -6.79, lng: 39.21 },
    ...place,
  });
  const survey = await asB.accounts.applications.recordSurvey({ applicationId: applied.application.id, feasibility: "feasible", findings: `${MARK} findings` });
  const moving = await asB.accounts.relocations.request({
    accountId: account.id,
    fromServicePointId: servicePoint.id,
    to: { address: `${MARK} new plot`, ...place },
    reason: `${MARK} relocation`,
  });
  const older = await asB.accounts.create({ customerId: customer.id });
  await asB.accounts.activate({ accountId: older.id, reason: `${MARK} activated`, override: true });
  const succeeded = await asB.accounts.succeed({ id: randomUUID(), accountId: older.id, basis: "relocation_new_number", reason: `${MARK} succession` });
  return {
    application: applied.application.id,
    surveyApproval: survey.approval!.id,
    relocation: moving.relocation.id,
    predecessor: older.id,
    successor: succeeded.successor.id,
    succeedCommand: succeeded.command.id,
    customer: customer.id,
    contact: customer.contacts[0]!.id,
    account: account.id,
    accountNumber: account.number,
    child: child.id,
    servicePoint: servicePoint.id,
    command,
    writeOff: writeOff.approvalId,
  };
}

/**
 * Tenant B's Tariffs records, through the Tariffs API: a category assigned a tariff (two
 * versions, one ahead), a recurring and a fee charge item with amounts, and an invoice type
 * with a line template, a late-fee rule and a number taken from its counter.
 */
async function seedTariffs(asB: ReturnType<typeof callerFor>): Promise<TariffsCanary> {
  const tariff = await asB.tariffs.create({
    name: `${MARK} tariff`,
    type: "increasing_block",
    content: { type: "increasing_block", bands: [{ from: 0, to: 6, rate: 8250n }, { from: 6, to: null, rate: 9600n }] },
  });
  await asB.tariffs.addVersion({ tariffId: tariff.id, content: { type: "increasing_block", bands: [{ from: 0, to: null, rate: 9900n }] }, effectiveFrom: "2099-01-01" });
  const recurring = await asB.tariffs.chargeItems.create({ code: "canary_standing", name: `${MARK} standing charge`, type: "recurring", amount: 15_000n });
  const fee = await asB.tariffs.chargeItems.create({ code: "canary_fee", name: `${MARK} fee`, type: "fee", amount: 250_000n });
  await asB.tariffs.chargeItems.addAmountVersion({ chargeItemId: fee.id, amount: 300_000n, effectiveFrom: "2099-01-01" });
  const category = await asB.tariffs.categories.create({ code: "canary_category", name: `${MARK} category` });
  const assignment = await asB.tariffs.categories.assignTariff({ categoryId: category.id, tariffId: tariff.id, standingChargeItemId: recurring.id });
  const invoiceType = await asB.tariffs.invoiceTypes.create({
    code: "canary_invoice",
    name: `${MARK} invoice type`,
    appliesTo: "application",
    numbering: { prefix: "CB-", width: 5, start: 1 },
    overdue: { action: "pause_application", afterDays: 3 },
    lines: [{ chargeItemCode: "canary_fee" }],
    lateFeeRule: { triggerDays: 7, base: "overdue_balance", rateBp: 500, frequency: "monthly", cap: 100_000n },
  });
  await withTenant(t.app, tenants.b.id, (tx) => allocateInvoiceNumber(tx, tenants.b.id, invoiceType.id));
  return {
    category: category.id,
    assignment: assignment.id,
    tariff: tariff.id,
    tariffVersion: tariff.firstVersion.id,
    chargeItem: fee.id,
    chargeCode: fee.code,
    recurringItem: recurring.id,
    invoiceType: invoiceType.id,
    invoiceTypeCode: invoiceType.code,
  };
}

/**
 * Tenant B's GIS network, through the GIS API: tier, structure, a housed valve, an inlet
 * meter, a pipe, a service connection, DMA map data with a boundary valve, a subnetwork,
 * condition and valve logs, an open branch, and a GIS job with its asset and linked log.
 * The first GIS write seeds B's structure-attachment rules.
 */
async function seedNetwork(asB: ReturnType<typeof callerFor>, at: { dmaAreaId: string; routeId: string; userId: string; crewId: string }): Promise<GisCanary> {
  const here = { lat: -6.7924, lng: 39.2083 };
  const inlet = { lat: -6.7925, lng: 39.2084 };
  const tier = await asB.gis.tiers.create({ name: `${MARK} tier`, order: 1 });
  const chamber = await asB.gis.structures.create({ type: "chamber", name: `${MARK} chamber`, location: here });
  const valve = await asB.gis.nodes.create({ type: "valve", name: `${MARK} valve`, location: here, structureId: chamber.id, isOpen: true });
  const meter = await asB.gis.nodes.create({ type: "meter", name: `${MARK} inlet meter`, location: inlet });
  const main = await asB.gis.pipes.create({ fromNodeId: meter.id, toNodeId: valve.id, path: [inlet, here], diameterMm: 110 });
  const connection = await asB.gis.connections.create({ connectionNumber: `${MARK}-SC1`, location: here, pipeId: main.id, servicePointId: randomUUID() });
  const dma = await asB.gis.dmas.create({
    areaId: at.dmaAreaId,
    color: "#3B82F6",
    tierId: tier.id,
    inletMeterId: meter.id,
    boundaryValveIds: [valve.id],
    ring: [
      { lat: -6.79, lng: 39.2 },
      { lat: -6.79, lng: 39.21 },
      { lat: -6.8, lng: 39.21 },
    ],
  });
  const subnetwork = await asB.gis.subnetworks.create({ name: `${MARK} subnetwork`, tierId: tier.id, controllerNodeId: meter.id });
  const leakLog = await asB.gis.logs.recordCondition({ assetId: main.id, condition: "poor", note: `${MARK} leak` });
  const valveLog = await asB.gis.logs.recordValveState({ valveId: valve.id, isOpen: false, note: MARK });
  const branch = "canary-b-branch";
  await asB.gis.nodes.update({ id: meter.id, baseVersionId: meter.versionId, branch, patch: { name: `${MARK} meter on a branch` } });

  const leak = await asB.workOrders.create({
    title: `${MARK} leak repair`,
    kind: "leak",
    assetId: main.id,
    areaId: at.dmaAreaId,
    routeId: at.routeId,
    location: { latitude: here.lat, longitude: here.lng },
    assigneeId: at.userId,
    crewId: at.crewId,
  });
  await asB.workOrders.linkLog({ eventId: randomUUID(), workOrderId: leak.id, logKind: "condition", logId: leakLog.log.id });
  const current = await asB.gis.nodes.byId({ id: valve.id });
  return {
    valve: { id: valve.id, versionId: current.versionId },
    meter: meter.id,
    pipe: { id: main.id, versionId: (await asB.gis.pipes.byId({ id: main.id })).versionId },
    structure: { id: chamber.id, versionId: chamber.versionId },
    connection: { id: connection.id, versionId: connection.versionId },
    dma: { id: dma.id, versionId: dma.versionId },
    tier: tier.id,
    subnetwork: subnetwork.id,
    conditionLog: leakLog.log.id,
    valveLog: valveLog.log.id,
    branch,
    leakJob: leak.id,
  };
}

/**
 * How tenant A calls each endpoint: its normal calls, and calls aimed at B's records.
 * Every procedure must be listed, so a new endpoint cannot skip the canary.
 */
const CALLS: Record<string, (b: Canary) => unknown[]> = {
  health: () => [undefined],
  "organization.settings": () => [undefined],
  "config.list": () => [undefined],
  "config.history": () => [{ key: "kernel.regional" }],
  "config.set": () => [{ key: "kernel.regional", value: { timeZone: "Africa/Nairobi", locale: "en-KE" }, expectedVersion: 99 }],
  "access.me": () => [undefined],
  "access.myPhone": () => [undefined],
  "access.setMyPhone": () => [{ phone: "0712000001" }, { phone: null }],
  "access.phones": () => [undefined],
  "access.setPhone": (b) => [{ userId: b.member, phone: "0712000002" }, { userId: b.member, phone: null }],
  // Identity writes need the auth connection, which this caller lacks; `kernel/staff.test.ts` covers tenant B.
  "access.addMember": () => [{ name: "Canary", username: "canarya", password: "canary password", role: "clerk" }],
  "access.setRole": (b) => [{ userId: b.member, role: "cashier" }],
  "access.grants": () => [undefined],
  "access.grant": (b) => [{ userId: b.member, permission: "accounts:read" }],
  "access.revoke": (b) => [{ userId: b.member, permission: "settings:manage" }],
  "access.scopes": () => [undefined],
  "access.setScope": (b) => [{ userId: b.member, areaIds: [], routeIds: [] }],
  "hierarchy.areas": () => [undefined, { includeArchived: true }],
  "hierarchy.createArea": (b) => [{ level: "zone", code: "AZ", name: "Under B", parentId: b.scheme }],
  "hierarchy.updateArea": (b) => [{ id: b.scheme, name: "Renamed by A" }],
  "hierarchy.archiveArea": (b) => [{ id: b.scheme }],
  "hierarchy.restoreArea": (b) => [{ id: b.scheme }],
  "hierarchy.routes": () => [undefined, { includeArchived: true }],
  "hierarchy.createRoute": (b) => [{ code: "AR", name: "Under B", parentId: b.route }, { code: "AR2", name: "In B", areaId: b.scheme }],
  "hierarchy.updateRoute": (b) => [{ id: b.route, name: "Renamed by A" }],
  "hierarchy.archiveRoute": (b) => [{ id: b.route }],
  "hierarchy.restoreRoute": (b) => [{ id: b.route }],
  "entitlements.list": () => [undefined],
  "audit.list": () => [undefined, { limit: 500 }],
  "audit.verify": () => [undefined],
  "exceptions.list": () => [undefined, { view: "resolved" }],
  "exceptions.summary": () => [undefined],
  "exceptions.assign": (b) => [{ id: b.exception, ownerUserId: null }],
  "exceptions.start": (b) => [{ id: b.exception }],
  "exceptions.resolve": (b) => [{ id: b.exception, note: "Resolved by A" }],
  "exceptions.reopen": (b) => [{ id: b.exception }],
  "exceptions.retry": (b) => [{ id: b.exception }],
  "approvals.list": () => [undefined, { view: "open" }, { view: "closed" }],
  "approvals.get": (b) => [{ id: b.approval }],
  "approvals.approve": (b) => [{ id: b.approval }],
  "approvals.reject": (b) => [{ id: b.approval, note: "Rejected by A" }],
  "approvals.cancel": (b) => [{ id: b.approval }],
  "files.announce": (b) => [
    { id: b.file, subjectKind: "dispute", subjectId: `${MARK}-1`, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    { id: randomUUID(), subjectKind: "work_order", subjectId: b.workOrder, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    { id: randomUUID(), subjectKind: "gis_asset", subjectId: b.gis.valve.id, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
  ],
  "files.confirm": (b) => [{ id: b.file }],
  "files.list": (b) => [
    { subjectKind: "dispute", subjectId: `${MARK}-1` },
    { subjectKind: "work_order", subjectId: b.workOrder },
    { subjectKind: "gis_asset", subjectId: b.gis.valve.id },
  ],
  "files.remove": (b) => [{ id: b.file }],
  "notifications.list": () => [undefined],
  "notifications.unreadCount": () => [undefined],
  "notifications.markRead": (b) => [{ ids: [b.notification] }, {}],
  "integrations.apiKeys.list": () => [undefined],
  "integrations.apiKeys.create": () => [{ name: "A's key", permissions: ["accounts:read"] }],
  "integrations.apiKeys.revoke": (b) => [{ id: b.integrations.key }],
  "integrations.webhooks.eventTypes": () => [undefined],
  "integrations.webhooks.list": () => [undefined],
  "integrations.webhooks.create": () => [{ url: "https://example.com/a", eventTypes: ["payments.payment_recorded"] }],
  "integrations.webhooks.update": (b) => [{ id: b.integrations.endpoint, description: "Renamed by A" }],
  "integrations.webhooks.pause": (b) => [{ id: b.integrations.endpoint }],
  "integrations.webhooks.resume": (b) => [{ id: b.integrations.endpoint }],
  "integrations.webhooks.rotateSecret": (b) => [{ id: b.integrations.endpoint }],
  "integrations.webhooks.test": (b) => [{ id: b.integrations.endpoint }],
  "integrations.webhooks.deliveries.list": (b) => [undefined, { endpointId: b.integrations.endpoint }],
  "integrations.webhooks.deliveries.get": (b) => [{ id: b.integrations.delivery }],
  "integrations.webhooks.deliveries.redeliver": (b) => [{ id: b.integrations.delivery }],
  "support.list": () => [undefined],
  "support.grant": () => [{ engineerEmail: "canary@flowless.example", reason: "Tenant A's own ticket", hours: 1 }],
  "support.revoke": (b) => [{ id: b.grant }],
  "workOrders.kinds": () => [undefined],
  "workOrders.mine": () => [undefined],
  "workOrders.list": (b) => [undefined, { parentId: b.workOrder }, { crewId: b.crew }, { assigneeId: b.member }, { statuses: ["submitted"] }],
  "workOrders.byId": (b) => [{ id: b.workOrder }, { id: b.gis.leakJob }],
  "workOrders.history": (b) => [{ workOrderId: b.workOrder }],
  "workOrders.comments": (b) => [{ workOrderId: b.workOrder }],
  "workOrders.create": (b) => [
    { title: "A's inspection", kind: "inspection_general" },
    { title: "Under B's job", kind: "inspection_general", parentId: b.workOrder },
    { title: "In B's area", kind: "inspection_general", areaId: b.scheme, routeId: b.route },
    { title: "B's crew", kind: "inspection_general", crewId: b.crew },
    { title: "For B's clerk", kind: "inspection_general", assigneeId: b.member },
    { id: b.workOrder, title: "B's id", kind: "inspection_general" },
  ],
  "workOrders.assign": (b) => [{ id: b.workOrder, assigneeId: null }],
  "workOrders.schedule": (b) => [{ id: b.workOrder, dueAt: new Date(Date.now() + 3_600_000), priority: "urgent" }],
  "workOrders.cancel": (b) => [{ id: b.workOrder, cascade: true }],
  "workOrders.transition": (b) => [{ eventId: randomUUID(), workOrderId: b.workOrder, action: { type: "hold", reason: "A was here" } }],
  "workOrders.review": (b) => [{ eventId: randomUUID(), workOrderId: b.workOrder, decision: "approve" }],
  "workOrders.finalize": (b) => [{ eventId: randomUUID(), workOrderId: b.workOrder }],
  "workOrders.addAsset": (b) => [{ eventId: randomUUID(), workOrderId: b.workOrder, assetId: randomUUID() }],
  "workOrders.changeSet": (b) => [{ workOrderId: b.workOrder }],
  "workOrders.linkLog": (b) => [
    { eventId: randomUUID(), workOrderId: b.workOrder, logKind: "condition", logId: randomUUID() },
    { eventId: randomUUID(), workOrderId: b.gis.leakJob, logKind: "condition", logId: b.gis.conditionLog },
  ],
  "workOrders.comment": (b) => [
    { id: randomUUID(), workOrderId: b.workOrder, body: "A's note" },
    { id: b.comment, workOrderId: b.workOrder, body: "A's note" },
  ],
  "workOrders.bulkPreview": (b) => [
    { kind: "inspection_general", areaId: b.gis.dma.id },
    { kind: "capture_nodes", areaId: b.gis.dma.id, assigneeIds: [b.member] },
    { kind: "capture_nodes", areaId: b.scheme },
  ],
  "workOrders.createBulk": (b) => [
    { id: randomUUID(), kind: "capture_nodes", areaId: b.gis.dma.id, title: "In B's DMA" },
    { id: randomUUID(), kind: "capture_nodes", areaId: b.scheme, title: "In B's scheme" },
    { id: b.workOrder, kind: "capture_nodes", areaId: b.gis.dma.id, title: "B's id" },
  ],
  "workOrders.crews.list": () => [undefined, { includeArchived: true }],
  "workOrders.crews.create": () => [{ name: "A's crew" }],
  "workOrders.crews.rename": (b) => [{ id: b.crew, name: "Renamed by A" }],
  "workOrders.crews.archive": (b) => [{ id: b.crew }],
  "workOrders.crews.addMember": (b) => [{ crewId: b.crew, userId: b.member }],
  "workOrders.crews.removeMember": (b) => [{ crewId: b.crew, userId: b.member }],
  // GIS (Phase 2 W3): A's own calls, and calls aimed at B's assets, branch, logs, DMA, tier and subnetwork.
  "gis.nodes.list": (b) => [undefined, { branch: b.gis.branch }, { types: ["valve"] }],
  "gis.nodes.page": (b) => [{}, { branch: b.gis.branch, cursor: b.gis.valve.id }],
  "gis.nodes.byId": (b) => [{ id: b.gis.valve.id }, { id: b.gis.meter, branch: b.gis.branch }],
  "gis.nodes.history": (b) => [{ id: b.gis.valve.id }],
  "gis.nodes.create": (b) => [
    { type: "junction", name: "A's junction", location: A_HERE },
    { id: b.gis.valve.id, type: "junction", name: "B's id", location: A_HERE },
    { type: "valve", name: "In B's chamber", location: A_HERE, isOpen: true, structureId: b.gis.structure.id },
    { type: "junction", name: "On B's branch", location: A_HERE, branch: b.gis.branch },
  ],
  "gis.nodes.update": (b) => [
    { id: b.gis.valve.id, baseVersionId: b.gis.valve.versionId, patch: { name: "Renamed by A" } },
    { id: b.gis.valve.id, baseVersionId: b.gis.valve.versionId, branch: "a-branch", patch: { name: "Renamed by A" } },
  ],
  "gis.nodes.delete": (b) => [{ id: b.gis.valve.id, baseVersionId: b.gis.valve.versionId }],
  "gis.nodes.deleted": () => [undefined],
  "gis.nodes.deleteImpact": (b) => [{ id: b.gis.valve.id }],
  "gis.nodes.restore": (b) => [{ id: b.gis.valve.id }],
  "gis.structures.list": (b) => [undefined, { branch: b.gis.branch }],
  "gis.structures.page": () => [{}],
  "gis.structures.byId": (b) => [{ id: b.gis.structure.id }],
  "gis.structures.history": (b) => [{ id: b.gis.structure.id }],
  "gis.structures.create": (b) => [
    { type: "vault", name: "A's vault", location: A_HERE },
    { id: b.gis.structure.id, type: "vault", name: "B's id", location: A_HERE },
  ],
  "gis.structures.update": (b) => [{ id: b.gis.structure.id, baseVersionId: b.gis.structure.versionId, patch: { name: "Renamed by A" } }],
  "gis.structures.delete": (b) => [{ id: b.gis.structure.id, baseVersionId: b.gis.structure.versionId }],
  "gis.structures.deleted": () => [undefined],
  "gis.structures.deleteImpact": (b) => [{ id: b.gis.structure.id }],
  "gis.structures.restore": (b) => [{ id: b.gis.structure.id }],
  "gis.pipes.list": (b) => [undefined, { branch: b.gis.branch }],
  "gis.pipes.page": () => [{}],
  "gis.pipes.byId": (b) => [{ id: b.gis.pipe.id }],
  "gis.pipes.history": (b) => [{ id: b.gis.pipe.id }],
  "gis.pipes.create": (b) => [{ fromNodeId: b.gis.meter, toNodeId: b.gis.valve.id, path: [A_HERE, A_THERE], diameterMm: 100 }],
  "gis.pipes.update": (b) => [{ id: b.gis.pipe.id, baseVersionId: b.gis.pipe.versionId, patch: { diameterMm: 1 } }],
  "gis.pipes.delete": (b) => [{ id: b.gis.pipe.id, baseVersionId: b.gis.pipe.versionId }],
  "gis.pipes.deleted": () => [undefined],
  "gis.pipes.deleteImpact": (b) => [{ id: b.gis.pipe.id }],
  "gis.pipes.restore": (b) => [{ id: b.gis.pipe.id }],
  "gis.connections.list": (b) => [undefined, { branch: b.gis.branch }],
  "gis.connections.byId": (b) => [{ id: b.gis.connection.id }],
  "gis.connections.create": (b) => [
    { connectionNumber: "A-SC1", location: A_HERE },
    { connectionNumber: "A-SC2", location: A_HERE, pipeId: b.gis.pipe.id },
    { id: b.gis.connection.id, connectionNumber: "A-SC3", location: A_HERE },
  ],
  "gis.connections.update": (b) => [{ id: b.gis.connection.id, baseVersionId: b.gis.connection.versionId, patch: { connectionNumber: "A-X" } }],
  "gis.connections.delete": (b) => [{ id: b.gis.connection.id, baseVersionId: b.gis.connection.versionId }],
  "gis.connections.deleted": () => [undefined],
  "gis.connections.deleteImpact": (b) => [{ id: b.gis.connection.id }],
  "gis.connections.restore": (b) => [{ id: b.gis.connection.id }],
  "gis.dmas.list": (b) => [undefined, { branch: b.gis.branch }],
  "gis.dmas.byId": (b) => [{ id: b.gis.dma.id }],
  "gis.dmas.history": (b) => [{ id: b.gis.dma.id }],
  "gis.dmas.analysis": (b) => [{ id: b.gis.dma.id }],
  "gis.dmas.create": (b) => [
    { areaId: b.gis.dma.id, color: "#112233", tierId: b.gis.tier, inletMeterId: b.gis.meter, ring: A_RING },
    { areaId: b.scheme, color: "#112233", tierId: b.gis.tier, inletMeterId: b.gis.meter, ring: A_RING },
  ],
  "gis.dmas.update": (b) => [{ id: b.gis.dma.id, baseVersionId: b.gis.dma.versionId, patch: { color: "#000000" } }],
  "gis.dmas.delete": (b) => [{ id: b.gis.dma.id, baseVersionId: b.gis.dma.versionId }],
  "gis.tiers.list": () => [undefined],
  "gis.tiers.create": () => [{ name: "A's tier", order: 1 }],
  "gis.tiers.update": (b) => [{ id: b.gis.tier, patch: { name: "Renamed by A" } }],
  "gis.tiers.delete": (b) => [{ id: b.gis.tier }],
  "gis.subnetworks.list": () => [undefined],
  "gis.subnetworks.byId": (b) => [{ id: b.gis.subnetwork }],
  "gis.subnetworks.create": (b) => [{ name: "On B's", tierId: b.gis.tier, controllerNodeId: b.gis.meter }],
  "gis.subnetworks.update": (b) => [{ id: b.gis.subnetwork, patch: { name: "Renamed by A" } }],
  "gis.subnetworks.delete": (b) => [{ id: b.gis.subnetwork }],
  "gis.subnetworks.members": (b) => [{ id: b.gis.subnetwork }],
  "gis.subnetworks.validate": (b) => [{ id: b.gis.subnetwork }],
  "gis.attachmentRules.list": () => [undefined],
  "gis.attachmentRules.set": () => [{ nodeType: "hydrant", structureTypes: ["kiosk"] }],
  "gis.trace.directional": (b) => [{ startNodeId: b.gis.meter, direction: "downstream" }],
  "gis.trace.isolation": (b) => [{ failedPipeId: b.gis.pipe.id }],
  "gis.logs.recordCondition": (b) => [
    { assetId: b.gis.pipe.id, condition: "critical" },
    { id: b.gis.conditionLog, assetId: b.gis.pipe.id, condition: "critical" },
  ],
  "gis.logs.recordValveState": (b) => [
    { valveId: b.gis.valve.id, isOpen: true },
    { id: b.gis.valveLog, valveId: b.gis.valve.id, isOpen: true },
  ],
  "gis.logs.conditionHistory": (b) => [{ assetId: b.gis.pipe.id }],
  "gis.logs.valveHistory": (b) => [{ valveId: b.gis.valve.id }],
  "gis.logs.conditionFeed": () => [undefined, { conditions: ["poor"] }],
  "gis.logs.valveFeed": () => [undefined],
  "gis.reconcile.branches": () => [undefined],
  "gis.reconcile.preview": (b) => [{ branch: b.gis.branch }],
  "gis.reconcile.post": (b) => [{ branch: b.gis.branch, token: "canary", override: true }],
  "gis.reconcile.discard": (b) => [{ branch: b.gis.branch }],
  "gis.reports.summary": () => [undefined],
  "gis.reports.conditionTrend": () => [undefined],
  "gis.reports.recentFindings": () => [undefined],
  "gis.reports.alerts": () => [undefined],
  // Accounts (Phase 3 F1): A's own calls, and calls aimed at B's customer, contact, accounts and service point.
  "accounts.create": (b) => [
    { customerId: b.accounts.customer },
    { customerId: b.accounts.customer, parentAccountId: b.accounts.account },
    { customerId: b.accounts.customer, parentAccountId: b.accounts.account, numbering: "own" },
  ],
  "accounts.get": (b) => [{ id: b.accounts.account }, { number: b.accounts.accountNumber }, { id: b.accounts.child }],
  "accounts.list": (b) => [
    undefined,
    { customerId: b.accounts.customer },
    { parentAccountId: b.accounts.account },
    { areaId: b.scheme },
    { routeId: b.route },
    { after: b.accounts.accountNumber },
  ],
  "accounts.search": (b) => [{ q: "customer" }, { q: b.accounts.accountNumber }, { q: "0733 999 888" }, { q: "canary-b@example.test" }],
  "accounts.nextNumberPreview": (b) => [undefined, { parentAccountId: b.accounts.account }],
  "accounts.customers.create": () => [
    { type: "person", name: "A's customer", nationalId: "CANARYID1", contacts: [{ channel: "phone", value: "0733 999 888" }] },
  ],
  "accounts.customers.update": (b) => [{ id: b.accounts.customer, patch: { name: "Renamed by A" } }],
  "accounts.customers.get": (b) => [{ id: b.accounts.customer }],
  "accounts.customers.list": (b) => [undefined, { after: b.accounts.customer }, { type: "person" }],
  "accounts.customers.search": () => [{ q: "customer" }, { q: "0733 999 888" }, { q: "canary-b@example.test" }, { q: "CANARYID1" }],
  "accounts.customers.duplicates": (b) => [{ customerId: b.accounts.customer }, { phone: "0733 999 888" }, { nationalId: "CANARYID1" }],
  "accounts.contacts.add": (b) => [{ customerId: b.accounts.customer, channel: "email", value: "a@a.test" }],
  "accounts.contacts.update": (b) => [{ id: b.accounts.contact, patch: { kind: "work" } }],
  "accounts.contacts.remove": (b) => [{ id: b.accounts.contact }],
  "accounts.servicePoints.create": (b) => [
    { accountId: b.accounts.account, address: "A at B's" },
    { accountId: b.accounts.account, address: "A at B's", schemeId: b.scheme, routeId: b.route, gisConnectionId: b.gis.connection.id },
  ],
  "accounts.servicePoints.update": (b) => [
    { id: b.accounts.servicePoint, patch: { address: "Renamed by A" } },
    { id: b.accounts.servicePoint, patch: { schemeId: b.scheme, routeId: b.route } },
  ],
  "accounts.servicePoints.setRouteOrder": (b) => [{ routeId: b.route, servicePointIds: [b.accounts.servicePoint] }],
  "accounts.servicePoints.get": (b) => [{ id: b.accounts.servicePoint }],
  "accounts.servicePoints.list": (b) => [undefined, { accountId: b.accounts.account }, { areaId: b.scheme }, { routeId: b.route }, { after: b.accounts.servicePoint }],
  // Tariffs (Phase 3 F2): A's own calls, and calls aimed at B's category, tariff, charge items and invoice type.
  // The account lifecycle (Phase 3 F3a): every command aimed at B's account, B's command id, B's write-off request.
  "accounts.markPendingPayment": (b) => [
    { accountId: b.accounts.account, reason: "A tries" },
    { id: b.accounts.command, accountId: b.accounts.account, reason: "A replays B's id" },
  ],
  "accounts.activate": (b) => [
    { accountId: b.accounts.account, reason: "A tries", override: true },
    { id: b.accounts.command, accountId: b.accounts.account, reason: "A replays B's id", connect: false, serviceReason: "x" },
  ],
  "accounts.makeDormant": (b) => [{ accountId: b.accounts.account, reason: "A tries" }],
  "accounts.reactivate": (b) => [{ accountId: b.accounts.account, reason: "A tries" }],
  "accounts.terminate": (b) => [
    { accountId: b.accounts.account, reason: "A tries", acknowledgeNoLedger: true },
    { accountId: b.accounts.child, reason: "A tries", approvalId: b.accounts.writeOff },
  ],
  "accounts.disconnectService": (b) => [{ accountId: b.accounts.account, reason: "A tries" }],
  "accounts.reconnectService": (b) => [{ accountId: b.accounts.account, reason: "A tries" }],
  "accounts.requestWriteOff": (b) => [{ accountId: b.accounts.account, amount: 1n, reasonCode: "OTHER", note: "A tries" }],
  "accounts.commands.list": (b) => [{ accountId: b.accounts.account }, { accountId: b.accounts.account, before: new Date() }],
  "accounts.statusRules": () => [undefined, { at: new Date(Date.now() + 86_400_000) }],
  "accounts.activation.status": (b) => [{ accountId: b.accounts.account }],
  "accounts.activation.tick": (b) => [{ accountId: b.accounts.account, gateKey: "initial_reading", note: "A tries" }],
  "accounts.activation.untick": (b) => [{ accountId: b.accounts.account, gateKey: "initial_reading" }],
  "accounts.activation.activate": (b) => [{ accountId: b.accounts.account, reason: "A tries", override: true }],
  // Applications, memberships, succession, relocation and change of name (Phase 3 F3b): aimed at B's ids.
  "accounts.applications.create": (b) => [
    { customerId: b.accounts.customer, address: "A at B's", schemeId: b.scheme, routeId: b.route },
    { id: b.accounts.application, newCustomer: { type: "person", name: "A applicant", contacts: [] }, address: "A replays B's id" },
    { newCustomer: { type: "person", name: "A applicant", contacts: [] }, address: "A at B's parent", parentAccountId: b.accounts.account, membershipClass: "member" },
  ],
  "accounts.applications.get": (b) => [{ id: b.accounts.application }],
  "accounts.applications.list": (b) => [undefined, { customerId: b.accounts.customer }, { after: b.accounts.application }, { stage: "enquiry" }],
  "accounts.applications.stages": () => [undefined],
  "accounts.applications.recordSurvey": (b) => [
    { applicationId: b.accounts.application, feasibility: "feasible", findings: "A tries" },
    { id: b.accounts.surveyApproval, applicationId: b.accounts.application, feasibility: "not_feasible", findings: "A replays" },
  ],
  "accounts.applications.submitApplication": (b) => [{ applicationId: b.accounts.application }],
  "accounts.applications.markInvoiced": (b) => [{ applicationId: b.accounts.application, invoiceRef: "A tries" }],
  "accounts.applications.markPaid": (b) => [{ applicationId: b.accounts.application, paymentRef: "A tries" }],
  "accounts.applications.startInstallation": (b) => [{ applicationId: b.accounts.application }],
  "accounts.applications.markReady": (b) => [{ applicationId: b.accounts.application }],
  "accounts.applications.convert": (b) => [{ applicationId: b.accounts.application }],
  "accounts.applications.reject": (b) => [{ applicationId: b.accounts.application, reason: "A tries" }],
  "accounts.applications.cancel": (b) => [{ applicationId: b.accounts.application, reason: "A tries" }],
  "accounts.memberships.classes": () => [undefined],
  "accounts.memberships.get": (b) => [{ accountId: b.accounts.child }],
  "accounts.memberships.setClass": (b) => [
    { accountId: b.accounts.child, membershipClass: "member" },
    { accountId: b.accounts.child, membershipClass: null },
  ],
  "accounts.succeed": (b) => [
    { accountId: b.accounts.account, basis: "relocation_new_number", reason: "A tries" },
    { accountId: b.accounts.child, basis: "full_membership", customerId: b.accounts.customer, reason: "A tries" },
    { id: b.accounts.succeedCommand, accountId: b.accounts.predecessor, basis: "relocation_new_number", reason: "A replays B's id" },
  ],
  "accounts.changeName": (b) => [
    { accountId: b.accounts.account, customerId: b.accounts.customer, effectiveDate: "2025-01-01", reason: "A tries" },
    { id: b.accounts.succeedCommand, accountId: b.accounts.successor, newCustomer: { type: "person", name: "A", contacts: [] }, effectiveDate: "2025-01-01", reason: "A replays B's id" },
  ],
  "accounts.holders.list": (b) => [{ accountId: b.accounts.account }, { accountId: b.accounts.successor }],
  "accounts.holders.at": (b) => [{ accountId: b.accounts.account, date: "2025-01-01" }],
  "accounts.relocations.request": (b) => [
    { accountId: b.accounts.account, fromServicePointId: b.accounts.servicePoint, to: { address: "A at B's" }, reason: "A tries" },
    { id: b.accounts.relocation, accountId: b.accounts.account, fromServicePointId: b.accounts.servicePoint, to: { address: "A replays", schemeId: b.scheme }, reason: "A tries", feeItemCodes: ["x"] },
  ],
  "accounts.relocations.recordSurvey": (b) => [{ relocationId: b.accounts.relocation, feasibility: "feasible", findings: "A tries" }],
  "accounts.relocations.recordWork": (b) => [{ relocationId: b.accounts.relocation, finalReading: "1", initialReading: "2" }],
  "accounts.relocations.complete": (b) => [{ relocationId: b.accounts.relocation, finalReading: "1" }],
  "accounts.relocations.cancel": (b) => [{ relocationId: b.accounts.relocation, reason: "A tries" }],
  "accounts.relocations.get": (b) => [{ id: b.accounts.relocation }],
  "accounts.relocations.list": (b) => [undefined, { accountId: b.accounts.account }, { after: b.accounts.relocation }, { status: "requested" }],
  "accounts.dataQuality.rules": () => [undefined],
  "accounts.dataQuality.summary": () => [undefined],
  "accounts.dataQuality.findings": (b) => [
    ...DATA_QUALITY_RULE_KEYS.map((rule) => ({ rule, limit: 200 })),
    { rule: "account_no_phone", after: b.accounts.accountNumber },
    { rule: "zone_equals_route", after: b.accounts.accountNumber, limit: 1 },
  ],
  "accounts.dataQuality.customerDuplicates": (b) => [undefined, { limit: 100 }, { after: { matchedOn: "phone", key: b.accounts.accountNumber } }],
  "tariffs.list": () => [undefined, { active: true }, { type: "increasing_block" }],
  "tariffs.get": (b) => [{ id: b.tariffs.tariff }],
  "tariffs.create": () => [
    { name: "A tariff", type: "uniform", content: { type: "uniform", rate: 9500n } },
    { name: "A flat tariff", type: "flat_rate", flatBasis: "pipe_size", content: { type: "flat_rate", amounts: [{ key: "15mm", amount: 5_000n }] } },
  ],
  "tariffs.update": (b) => [{ id: b.tariffs.tariff, name: "Renamed by A", active: false }],
  "tariffs.addVersion": (b) => [{ tariffId: b.tariffs.tariff, content: { type: "increasing_block", bands: [{ from: 0, to: null, rate: 1n }] } }],
  "tariffs.versions": (b) => [{ tariffId: b.tariffs.tariff }],
  "tariffs.inForce": (b) => [{ tariffId: b.tariffs.tariff }, { tariffId: b.tariffs.tariff, date: "2099-06-01" }],
  "tariffs.nextEffectiveDate": () => [undefined],
  "tariffs.simulateLateFee": (b) => [
    { invoiceTypeId: b.tariffs.invoiceType, balance: 100_000n, daysOverdue: 40 },
    { rule: { triggerDays: 1, base: "overdue_balance", rateBp: 100, frequency: "once" }, balance: 100_000n, daysOverdue: 40 },
  ],
  "tariffs.categories.list": () => [undefined, { includeInactive: true }],
  "tariffs.categories.get": (b) => [{ id: b.tariffs.category }],
  "tariffs.categories.create": () => [{ code: "a_category", name: "A category" }],
  "tariffs.categories.update": (b) => [{ id: b.tariffs.category, name: "Renamed by A" }],
  "tariffs.categories.deactivate": (b) => [{ id: b.tariffs.category }],
  "tariffs.categories.reactivate": (b) => [{ id: b.tariffs.category }],
  "tariffs.categories.assignTariff": (b) => [
    { categoryId: b.tariffs.category, tariffId: b.tariffs.tariff },
    { categoryId: b.tariffs.category, standingChargeItemId: b.tariffs.recurringItem, meterRentItemId: null },
  ],
  "tariffs.chargeItems.list": () => [undefined, { type: "fee" }, { active: false }],
  "tariffs.chargeItems.get": (b) => [{ id: b.tariffs.chargeItem }, { code: b.tariffs.chargeCode }],
  "tariffs.chargeItems.create": () => [{ code: "a_fee", name: "A fee", type: "fee", amount: 1_000n }],
  "tariffs.chargeItems.update": (b) => [{ id: b.tariffs.chargeItem, name: "Renamed by A" }],
  "tariffs.chargeItems.addAmountVersion": (b) => [{ chargeItemId: b.tariffs.chargeItem, amount: 1n }],
  "tariffs.chargeItems.deactivate": (b) => [{ id: b.tariffs.chargeItem }],
  "tariffs.chargeItems.reactivate": (b) => [{ id: b.tariffs.chargeItem }],
  "tariffs.invoiceTypes.list": () => [undefined, { appliesTo: "application" }],
  "tariffs.invoiceTypes.get": (b) => [{ id: b.tariffs.invoiceType }, { code: b.tariffs.invoiceTypeCode }],
  "tariffs.invoiceTypes.create": (b) => [
    { code: "a_invoice", name: "A invoice type", appliesTo: "account" },
    { code: "a_invoice_2", name: "A invoice type 2", appliesTo: "account", lines: [{ chargeItemCode: b.tariffs.chargeCode }] },
  ],
  "tariffs.invoiceTypes.update": (b) => [{ id: b.tariffs.invoiceType, name: "Renamed by A", dueDays: 1 }],
  "tariffs.invoiceTypes.setLines": (b) => [{ id: b.tariffs.invoiceType, lines: [] }],
  "tariffs.invoiceTypes.setLateFeeRule": (b) => [{ id: b.tariffs.invoiceType, rule: null }],
  "billing.invoices.issueUsage": (b) => [
    { idempotencyKey: "canary-a-bill-1", accountId: randomUUID(), categoryId: b.tariffs.category, invoiceTypeId: b.tariffs.invoiceType, period: "2026-02", reading: { dial: 110 }, readings: [{ period: "2026-01", kind: "actual", dial: 100 }] },
    // B's account and invoice type under A's key: nothing of B's may come back.
    { idempotencyKey: "canary-a-bill-2", accountId: b.billing.account, categoryId: b.tariffs.category, invoiceTypeId: b.tariffs.invoiceType, period: "2026-10", reading: { dial: 110 }, readings: [{ period: "2026-09", kind: "actual", dial: 100 }] },
  ],
  "billing.invoices.issueFinal": (b) => [
    { eventKey: "canary-a-final-1", accountId: randomUUID(), categoryId: b.tariffs.category, invoiceTypeId: b.tariffs.invoiceType, period: "2026-02", dial: 110, readings: [{ period: "2026-01", kind: "actual", dial: 100 }] },
    // B's account, invoice type and fee item under A's key: nothing of B's may come back.
    { eventKey: "canary-a-final-2", accountId: b.billing.account, categoryId: b.tariffs.category, invoiceTypeId: b.tariffs.invoiceType, period: "2026-10", dial: 110, readings: [{ period: "2026-09", kind: "actual", dial: 100 }], turnOffFeeChargeItemId: b.tariffs.chargeItem },
  ],
  "billing.adjustments.request": (b) => [{ accountId: b.billing.account, kind: "credit_note", amount: 100n, reasonCode: "OTHER", note: "A asks about B's account", relatedDocumentId: b.billing.document }],
  "billing.creditNotes.issue": (b) => [
    { approvalId: b.approval, accountId: b.billing.account, invoiceTypeId: b.tariffs.invoiceType, relatedDocumentId: b.billing.document, lines: [{ description: "x", amount: 100n }], note: "x" },
  ],
  "billing.debitNotes.issue": (b) => [
    { approvalId: b.approval, accountId: b.billing.account, invoiceTypeId: b.tariffs.invoiceType, relatedDocumentId: b.billing.document, lines: [{ description: "x", amount: 100n }], note: "x" },
  ],
  "billing.cycles.open": (b) => [{ routeId: b.metering.route, period: "2026-10" }, { id: b.billing.cycle, routeId: b.metering.route, period: "2026-10" }],
  "billing.cycles.list": (b) => [{}, { routeId: b.metering.route }, { period: "2026-10" }],
  "billing.cycles.get": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.advance": (b) => [{ cycleId: b.billing.cycle, to: "reading_window" }],
  "billing.cycles.close": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.run": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.retry": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.progress": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.accounts": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.completeness": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.recordOutcome": (b) => [{ cycleId: b.billing.cycle, accountId: b.billing.account, outcome: "excluded", reason: "A excludes B's account" }],
  "billing.cycles.review.queue": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.review.bulkApprove": (b) => [{ cycleId: b.billing.cycle }],
  "billing.cycles.review.decide": (b) => [{ cycleId: b.billing.cycle, accountId: b.billing.account, decision: "approve" }],
  "billing.documents.get": (b) => [{ id: b.billing.document }],
  "billing.documents.list": (b) => [{}, { accountId: b.billing.account }, { kind: "invoice", limit: 5 }],
  "billing.documents.void": (b) => [{ idempotencyKey: "canary-a-void-1", documentId: b.billing.document, reason: "A voids B's invoice" }],
  "billing.documents.rebill": (b) => [
    { idempotencyKey: "canary-a-rebill-1", documentId: b.billing.document, reason: "x", bill: { accountId: b.billing.account, categoryId: b.tariffs.category, invoiceTypeId: b.tariffs.invoiceType, period: "2026-10", reading: { dial: 110 }, readings: [] } },
  ],
  "metering.meters.list": (b) => [{}, { search: b.metering.meter }, { status: "installed" }],
  "metering.meters.get": (b) => [{ meterId: b.metering.meter }],
  "metering.meters.register": () => [{ serial: "CANARY-A-1", dialDigits: 5 }],
  "metering.meters.changeStatus": (b) => [{ meterId: b.metering.spare, to: "disposed", reason: "A disposes of B's meter" }],
  "metering.installations.list": (b) => [{}, { meterId: b.metering.meter }, { servicePointId: b.metering.servicePoint }],
  "metering.installations.install": (b) => [{ meterId: b.metering.spare, servicePointId: b.metering.servicePoint, installedAt: new Date("2026-04-01T08:00:00Z") }],
  "metering.installations.remove": (b) => [{ meterId: b.metering.meter, removedAt: new Date("2026-04-01T08:00:00Z"), reason: "A removes B's meter" }],
  "metering.installations.replace": (b) => [
    { oldMeterId: b.metering.meter, newMeterId: b.metering.spare, replacedAt: new Date("2026-04-01T08:00:00Z"), reason: "x", finalReading: { value: 30 }, initialReading: { value: 0 } },
  ],
  "metering.readings.record": (b) => [{ meterId: b.metering.meter, value: 40, readAt: new Date("2026-04-01T08:00:00Z"), source: "office" }],
  "metering.readings.recordEstimate": (b) => [{ meterId: b.metering.meter, value: 40, readAt: new Date("2026-04-01T08:00:00Z") }],
  "metering.readings.correct": (b) => [{ readingId: b.metering.reading, value: 26, source: "office", reason: "A corrects B's reading" }],
  "metering.readings.approve": (b) => [{ readingId: b.metering.flagged, reason: "A approves B's reading" }],
  "metering.readings.void": (b) => [{ readingId: b.metering.reading, reason: "A voids B's reading" }],
  "metering.readings.get": (b) => [{ readingId: b.metering.reading }],
  "metering.readings.photo": (b) => [{ readingId: b.metering.reading }],
  "metering.readings.photoRule": () => [undefined],
  "metering.readings.list": (b) => [{}, { meterId: b.metering.meter }, { servicePointId: b.metering.servicePoint }, { needsReview: true }],
  "metering.readings.latestActual": (b) => [{ meterId: b.metering.meter }, { servicePointId: b.metering.servicePoint }],
  "metering.attempts.record": (b) => [{ servicePointId: b.metering.servicePoint, outcome: "meter_faulty", attemptedAt: new Date("2026-04-03T08:00:00Z") }],
  "metering.attempts.list": (b) => [{}, { servicePointId: b.metering.servicePoint }, { cycleDate: "2026-04-30" }],
  "metering.outcomes.mapping": () => [undefined],
  "metering.misses.get": (b) => [{ servicePointId: b.metering.servicePoint }],
  "metering.snapshots.take": (b) => [{ routeId: b.metering.route, cycleDate: "2026-05-31" }, { routeId: b.metering.route, cycleDate: "2026-04-30" }],
  "metering.snapshots.list": (b) => [{}, { routeId: b.metering.route }],
  "metering.snapshots.get": (b) => [{ snapshotId: b.metering.snapshot }, { routeId: b.metering.route, cycleDate: "2026-04-30" }],
  "metering.snapshots.tasks": (b) => [{ snapshotId: b.metering.snapshot }],
  "metering.disagreements.list": () => [{ state: "all" }, { state: "open" }],
  "metering.disagreements.get": (b) => [{ id: b.metering.disagreement }],
  "metering.disagreements.byReading": (b) => [{ readingId: b.metering.reading }],
  "metering.disagreements.confirmStaff": (b) => [{ id: b.metering.disagreement, reason: "A confirms B's case" }],
  "metering.disagreements.acceptCustomer": (b) => [{ id: b.metering.disagreement, reason: "A accepts B's case" }],
  "metering.disagreements.requestReread": (b) => [{ id: b.metering.disagreement, reason: "A asks again" }],
  "metering.handovers.list": () => [{}, { pending: true }],
  "metering.handovers.linkClosing": (b) => [{ handoverId: b.metering.handover, readingId: b.metering.reading }],
  "metering.bulk.schedule": () => [{}],
  "metering.bulk.assignees": (b) => [{ dmaId: b.gis.dma.id }],
  "communications.messages.list": (b) => [undefined, { campaignId: b.communications.campaign }, { statuses: ["queued"], channels: ["sms"], purposes: ["campaign"], limit: 5 }],
  "communications.messages.get": (b) => [{ messageId: b.communications.message }],
  "communications.wallet.balance": () => [undefined],
  "communications.wallet.ledger": () => [undefined, { currency: "KES", limit: 5 }],
  "communications.wallet.topUp": () => [{ amount: 100n, currency: "KES", reference: `${MARK}-topup` }],
  "communications.wallet.reconcile": () => [undefined],
  "communications.campaigns.list": () => [undefined, { limit: 5 }],
  "communications.campaigns.get": (b) => [{ campaignId: b.communications.campaign }, { campaignId: b.communications.campaign, limit: 5, offset: 1 }],
  "communications.campaigns.create": (b) => [{ kind: "bill_ready", name: "A tries", cycleId: b.billing.cycle }, { kind: "reading_reminder", name: "A tries", routeId: b.metering.route, cycleDate: "2026-04-30" }],
  "communications.campaigns.run": (b) => [{ campaignId: b.communications.campaign }],
  "communications.campaigns.cancel": (b) => [{ campaignId: b.communications.campaign }],
  "communications.providers.list": () => [undefined],
  "communications.providers.set": () => [{ provider: "fake", credentials: { unitCost: 1 }, expectedVersion: 1, reason: "A tries" }],
  "communications.providers.setEnabled": () => [{ provider: "fake", enabled: false, reason: "A tries" }],
  "communications.providers.rotateCallbackSecret": () => [{ provider: "fake", reason: "A tries" }],
  "communications.fallback.list": () => [undefined, { limit: 5 }, { route: "print", state: "all" }, { route: "portal", state: "resolved" }],
  // Phase 9 P2. Staff procedures aimed at B's ids; the customer-side ones are called here with a staff session (they must refuse it) and, as a customer, in the customer-scope canary below.
  "nrw.balance.list": (b) => [undefined, { dmaId: b.nrw.dma }, { from: "2025-01-01", to: "2025-01-31", status: "ok" }],
  "nrw.balance.get": (b) => [{ id: b.nrw.run }],
  "nrw.balance.components": (b) => [{ id: b.nrw.run }],
  "nrw.balance.history": (b) => [{ dmaId: b.nrw.dma }],
  "nrw.balance.compute": (b) => [{ dmaId: b.nrw.dma, from: "2025-01-01", to: "2025-01-31" }],
  "collections.tasks.list": (b) => [undefined, { accountId: b.collections.account }, { open: true, action: "collector_task", stageKey: "canary", limit: 5 }, { unassigned: true }],
  "collections.tasks.get": (b) => [{ id: b.collections.task }],
  "collections.tasks.assign": (b) => [{ id: b.collections.task, assigneeUserId: b.member }],
  "collections.tasks.start": (b) => [{ id: b.collections.task }],
  "collections.tasks.note": (b) => [{ id: b.collections.task, note: "A notes B's task" }],
  "collections.tasks.complete": (b) => [{ id: b.collections.task, outcome: "paid" }],
  "collections.tasks.cancel": (b) => [{ id: b.collections.task, note: "A cancels B's task" }],
  "collections.runs.list": () => [undefined, { limit: 5 }],
  "collections.runs.preview": () => [undefined, { asOf: "2030-01-01" }],
  "collections.runs.evaluate": () => [undefined, { asOf: "2030-01-01" }],
  "collections.commitments.list": (b) => [undefined, { accountId: b.collections.account }, { status: "active", inGoodStanding: true }],
  "collections.commitments.kinds": () => [undefined],
  "collections.commitments.get": (b) => [{ id: b.collections.commitment }],
  "collections.commitments.create": (b) => [{ id: b.collections.commitment, accountId: b.collections.account, kind: "single_promise", total: 5000n, installments: [{ dueOn: "2030-02-01", amount: 5000n }] }, { id: randomUUID(), accountId: b.collections.account, kind: "single_promise", total: 100n, installments: [{ dueOn: "2030-02-01", amount: 100n }] }],
  "collections.commitments.cancel": (b) => [{ id: b.collections.commitment, note: "A cancels B's promise" }],
  "collections.commitments.check": () => [undefined],
  "collections.disconnection.list": () => [undefined, { asOf: "2030-01-01" }],
  "collections.disconnection.export": () => [undefined],
  "collections.disconnection.raiseJobs": (b) => [{ taskIds: [b.collections.task] }],
  "collections.disconnection.recordManual": (b) => [{ taskId: b.collections.task, reason: "A disconnects B's account" }],
  "collections.reconnection.raise": (b) => [{ accountId: b.collections.account }],
  "collections.reconnection.recordManual": (b) => [{ accountId: b.collections.account, reason: "A reconnects B's account" }],
  "collections.requests.list": (b) => [undefined, { accountId: b.collections.account }, { open: true, kind: "disconnection" }],
  "collections.writeOffs.reasons": () => [undefined, { kind: "write_off" }],
  "collections.writeOffs.position": (b) => [{ accountId: b.collections.account }],
  "collections.writeOffs.list": (b) => [undefined, { accountId: b.collections.account }, { kind: "penalty_waiver", limit: 5 }],
  "collections.writeOffs.get": (b) => [{ id: b.collections.writeOff }],
  "collections.writeOffs.request": (b) => [{ id: randomUUID(), kind: "write_off", accountId: b.collections.account, amount: 100n, reasonCode: "UNCOLLECTABLE", note: "A asks about B's account" }],
  "collections.writeOffs.retryPost": (b) => [{ id: b.collections.writeOff }],
  "collections.ageing.report": () => [undefined, { groupBy: ["zone", "category", "collector"], limit: 5 }],
  "collections.ageing.export": () => [undefined, { groupBy: ["collector"] }],
  "collections.disputes.list": (b) => [undefined, { accountId: b.collections.account }, { open: true, status: "open" }],
  "collections.disputes.get": (b) => [{ id: b.collections.dispute }],
  "collections.disputes.open": (b) => [{ accountId: b.collections.account, summary: "A opens a dispute on B's account" }, { id: b.collections.dispute, accountId: b.collections.account, summary: "A reuses B's dispute id" }],
  "collections.disputes.link": (b) => [{ id: b.collections.dispute, complaintId: randomUUID() }],
  "collections.disputes.note": (b) => [{ id: b.collections.dispute, note: "A notes B's dispute" }],
  "collections.disputes.cancel": (b) => [{ id: b.collections.dispute, note: "A cancels B's dispute" }],
  "collections.disputes.requestInspection": (b) => [{ id: b.collections.dispute }],
  "collections.disputes.recordFinding": (b) => [{ id: b.collections.dispute, finding: "A records B's finding" }],
  "collections.disputes.decide": (b) => [{ id: b.collections.dispute, outcome: "rejected", note: "A decides B's dispute" }],
  "collections.disputes.retryRebate": (b) => [{ id: b.collections.dispute }],
  "collections.exclusions.forAccounts": (b) => [{ accountIds: [b.collections.account] }],
  "collections.finalBillReview.list": () => [{ period: "2026-01" }, { period: "2026-01", status: "pending", reason: "no_dial", limit: 5 }, { period: "2026-02", status: "unqueued" }],
  "inventory.items.list": () => [undefined, { search: "CNB", belowReorder: true, kind: "consumable", active: true, limit: 5 }],
  "inventory.items.get": (b) => [{ id: b.inventory.item }, { id: b.inventory.serialItem }],
  "inventory.items.create": (b) => [{ code: "CNB-ITEM", name: "A takes B's code", kind: "fitting", unit: "each", ownerUserId: b.member }],
  "inventory.items.update": (b) => [{ id: b.inventory.item, name: "A renames B's item", reorderLevel: "9", active: false }],
  "inventory.stores.list": () => [undefined],
  "inventory.stores.create": () => [{ code: "CNB-ST", name: "A takes B's store code" }],
  "inventory.stores.update": (b) => [{ id: b.inventory.store, name: "A renames B's store", active: false }],
  "inventory.stock.receive": (b) => [{ id: b.inventory.movement, itemId: b.inventory.item, storeId: b.inventory.store, quantity: "1", unitCost: 1n }],
  "inventory.stock.adjust": (b) => [{ id: randomUUID(), itemId: b.inventory.item, storeId: b.inventory.store, direction: "remove", quantity: "1", reason: "A adjusts B's stock" }],
  "inventory.stock.transfer": (b) => [{ id: randomUUID(), itemId: b.inventory.item, fromStoreId: b.inventory.store, toStoreId: b.inventory.store, quantity: "1" }],
  "inventory.stock.writeOff": (b) => [{ id: randomUUID(), itemId: b.inventory.item, from: { storeId: b.inventory.store }, quantity: "1", reason: "A writes off B's stock" }, { id: randomUUID(), itemId: b.inventory.item, from: { holder: { kind: "crew", id: b.inventory.crew } }, quantity: "1", reason: "A writes off B's custody" }],
  "inventory.stock.reverse": (b) => [{ id: randomUUID(), movementId: b.inventory.movement, reason: "A reverses B's receipt" }],
  "inventory.stock.issue": (b) => [{ id: randomUUID(), itemId: b.inventory.item, storeId: b.inventory.store, holder: { kind: "crew", id: b.inventory.crew }, quantity: "1" }],
  "inventory.stock.returnFromHolder": (b) => [{ id: randomUUID(), itemId: b.inventory.item, holder: { kind: "crew", id: b.inventory.crew }, storeId: b.inventory.store, quantity: "1" }],
  "inventory.stock.consume": (b) => [{ id: randomUUID(), itemId: b.inventory.item, from: { holder: { kind: "crew", id: b.inventory.crew } }, quantity: "1" }, { id: randomUUID(), itemId: b.inventory.item, from: { storeId: b.inventory.store }, quantity: "1" }],
  "inventory.stock.onHand": (b) => [undefined, { itemId: b.inventory.item }, { storeId: b.inventory.store }],
  "inventory.stock.custody": (b) => [undefined, { itemId: b.inventory.item }, { holder: { kind: "crew", id: b.inventory.crew } }],
  "inventory.stock.holder": (b) => [{ holder: { kind: "crew", id: b.inventory.crew } }],
  "inventory.stock.movements": (b) => [undefined, { itemId: b.inventory.item }, { locationId: b.inventory.store, kinds: ["receipt"] }],
  "inventory.stock.movement": (b) => [{ id: b.inventory.movement }],
  "inventory.valuation.report": (b) => [undefined, { itemId: b.inventory.item, locations: true }, { itemId: b.inventory.serialItem }],
  "inventory.serials.list": (b) => [undefined, { itemId: b.inventory.serialItem }, { search: "CANARY" }, { storeId: b.inventory.store, status: "in_store" }],
  "inventory.serials.get": (b) => [{ serial: b.inventory.serial }],
  "inventory.serials.register": (b) => [{ itemId: b.inventory.serialItem, storeId: b.inventory.store, units: [{ id: randomUUID(), serial: b.inventory.serial, unitCost: null }] }],
  "inventory.serials.transfer": (b) => [{ id: randomUUID(), serial: b.inventory.serial, storeId: b.inventory.store }],
  "inventory.serials.retire": (b) => [{ id: randomUUID(), serial: b.inventory.serial, reason: "A retires B's meter" }],
  "inventory.serials.issue": (b) => [{ id: randomUUID(), serial: b.inventory.serial, holder: { kind: "crew", id: b.inventory.crew } }],
  "inventory.serials.returnToStore": (b) => [{ id: randomUUID(), serial: b.inventory.serial, storeId: b.inventory.store }],
  "inventory.serials.install": (b) => [{ id: randomUUID(), serial: b.inventory.serial, servicePointId: randomUUID() }],
  "inventory.serials.remove": (b) => [{ id: randomUUID(), serial: b.inventory.serial, servicePointId: randomUUID(), to: { storeId: b.inventory.store } }],
  "inventory.lowStock.check": () => [undefined],
  "inventory.charges.list": (b) => [undefined, { workOrderId: b.inventory.jobId }, { status: "skipped", itemId: b.inventory.item }],
  "inventory.charges.retry": (b) => [{ movementId: b.inventory.consumption }],
  "portal.branding.get": () => [undefined],
  "portal.branding.set": () => [{ displayName: "Canary Water A", logoUrl: null, primaryColor: "#112233", accentColor: null, supportPhone: null, supportEmail: null, termsText: null }],
  "portal.claims.issue": (b) => [{ customerId: b.accounts.customer, reason: "no_phone" }],
  "portal.claims.list": (b) => [{ customerId: b.accounts.customer }],
  "portal.claims.revoke": (b) => [{ claimId: b.portal.claim }],
  "portal.identities.list": (b) => [{ customerId: b.accounts.customer }],
  "portal.identities.unlink": (b) => [{ identityId: b.portal.identity, customerId: b.accounts.customer, reason: "canary check" }],
  "portal.identities.setStatus": (b) => [{ identityId: b.portal.identity, status: "disabled", reason: "canary check" }],
  "portal.me": () => [undefined],
  "portal.signOut": () => [{ everywhere: true }],
  // Phase 9 P3. The customer-side procedures take a customer token, so a staff session is refused; the customer-scope canary below calls them as a customer.
  "portal.bills.list": (b) => [{ accountId: b.billing.account }],
  "portal.bills.get": (b) => [{ id: b.billing.document }],
  "portal.bills.print": (b) => [{ id: b.billing.document }],
  "portal.bills.statement": (b) => [{ accountId: b.billing.account }],
  "portal.accounts.balance": (b) => [{ accountId: b.billing.account }],
  "portal.payments.list": (b) => [{ accountId: b.billing.account }],
  "portal.payments.get": (b) => [{ id: b.payments.allocated }],
  "portal.pay.initiate": (b) => [{ accountId: b.billing.account, amount: 10_000n, idempotencyKey: "canary-key-0001" }],
  "portal.pay.status": (b) => [{ requestId: b.payments.allocated }],
  "portal.bills.disputeReading": (b) => [{ id: randomUUID(), billId: b.billing.document, value: 1, photoFileId: randomUUID() }],
  "portal.complaints.categories": () => [undefined],
  "portal.complaints.create": (b) => [{ id: randomUUID(), category: "leak", accountId: b.billing.account, body: "A complains about B's account" }],
  "portal.complaints.list": () => [undefined],
  "portal.complaints.get": (b) => [{ id: b.portal.complaint }],
  "portal.complaints.addNote": (b) => [{ id: b.portal.complaint, body: "A adds to B's complaint" }],
  "portal.complaintDesk.list": () => [{}, { status: "open" }],
  "portal.complaintDesk.get": (b) => [{ id: b.portal.complaint }],
  "portal.complaintDesk.photos": (b) => [{ id: b.portal.complaint }],
  "portal.complaintDesk.linkCase": (b) => [{ complaintId: b.portal.complaint, kind: "dispute", ref: "DSP-CANARY" }],
  "portal.complaintDesk.assign": (b) => [{ id: b.portal.complaint, userId: randomUUID() }],
  "portal.complaintDesk.respond": (b) => [{ id: b.portal.complaint, body: "A answers B's complaint" }],
  "portal.complaintDesk.setStatus": (b) => [{ id: b.portal.complaint, status: "resolved", body: "A resolves B's complaint" }],
  "portal.readings.meters": () => [undefined],
  "portal.readings.submit": (b) => [{ id: randomUUID(), accountId: b.billing.account, value: 5 }],
  "portal.readings.list": (b) => [{ accountId: b.billing.account }],
  "portal.uploads.announce": (b) => [{ id: b.portal.file, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 10 }],
  "portal.uploads.confirm": (b) => [{ id: b.portal.file }],
  "portal.claim.submit": (b) => [{ transactionCode: "CANARYCODE1", accountNumber: b.accounts.accountNumber }],
  "portal.public.branding": () => [{ orgCode: tenants.a.slug }],
  "portal.public.otpRequest": () => [{ orgCode: tenants.a.slug, phone: "0700000777" }],
  "portal.public.otpVerify": (b) => [{ orgCode: tenants.a.slug, challengeId: b.portal.challenge, code: "123456" }],
  "portal.public.claimStart": (b) => [{ orgCode: tenants.a.slug, code: b.portal.claimCode, phone: "0700000777" }],
  "communications.fallback.resolve": (b) => [{ ids: [b.communications.fallback], resolution: "A tries" }],
  "communications.fallback.printList": () => [undefined, { route: "print" }],
  "communications.messages.retry": (b) => [{ messageId: b.communications.message }],
  "communications.messages.resend": (b) => [{ messageId: b.communications.message }],
  "communications.optOuts.list": () => [undefined, { active: false }],
  "communications.optOuts.add": () => [{ address: "254700000002", reason: "A tries" }],
  "communications.optOuts.lift": () => [{ address: "254700000002" }],
  "communications.templates.catalog": () => [undefined],
  "communications.templates.list": () => [undefined],
  "communications.templates.versions": (b) => [{ templateId: b.communications.message }],
  "communications.templates.preview": () => [{ key: "canary.hello", body: "Hi {{name}}" }],
  "communications.templates.save": () => [{ key: "canary.hello", language: "en", body: "A overwrites", expectedVersion: 1 }],
  "communications.templates.seedDefaults": () => [undefined],
  "communications.reminders.requestForRoute": (b) => [{ routeId: b.metering.route, cycleDate: "2026-05-31" }],
  "migration.templates.list": () => [undefined],
  "migration.templates.download": () => [{ entity: "accounts" }, { entity: "customers" }],
  "migration.batches.list": () => [undefined, { limit: 5 }],
  "migration.batches.get": (b) => [{ batchId: b.migration.batch }],
  "migration.batches.create": (b) => [{ id: b.migration.batch, name: "A takes B's id", tier: "A" }],
  "migration.batches.stage": (b) => [{ batchId: b.migration.batch }],
  "migration.batches.setMapping": (b) => [{ batchId: b.migration.batch, entity: "customers", mapping: { legacy_id: "id" } }],
  "migration.batches.validate": (b) => [{ batchId: b.migration.batch }],
  "migration.batches.dryRun": (b) => [{ batchId: b.migration.batch }],
  "migration.batches.commit": (b) => [{ batchId: b.migration.batch }, { batchId: b.migration.batch, allowErrors: true }],
  "migration.batches.rollback": (b) => [{ batchId: b.migration.batch, reason: "A rolls back B's batch" }],
  "migration.reconciliation.report": (b) => [undefined, { batchId: b.migration.batch }, { accountIds: [b.billing.account] }],
  "migration.reconciliation.accept": (b) => [{ idempotencyKey: "canary-a-variance-1", accountId: b.billing.account, reason: "A accepts B's difference", expectedDifference: "5" }],
  "migration.reconciliation.reverse": (b) => [{ varianceId: b.billing.variance, reason: "A reverses B's variance" }],
  "migration.reconciliation.signOff": (b) => [{ accountIds: [b.billing.account], batchId: b.migration.batch }],
  "migration.reconciliation.readiness": (b) => [undefined, { batchId: b.migration.batch }, { accountIds: [b.billing.account] }],
  "migration.parallelRun.periods": () => [undefined],
  "migration.parallelRun.report": (b) => [{ period: "2026-01" }, { period: "2026-01", batchId: b.migration.batch }],
  "migration.parallelRun.csv": () => [{ period: "2026-01" }],
  "migration.replay.verify": (b) => [undefined, { batchId: b.migration.batch }, { accountIds: [b.billing.account], onlyDifferences: true }],
  "migration.baseline.scan": () => [undefined],
  "migration.errors.list": (b) => [{ batchId: b.migration.batch }],
  "migration.errors.report": (b) => [{ batchId: b.migration.batch }],
  "payments.queue": (b) => [{}, { states: ["unmatched"] }, { accountId: b.billing.account }, { search: "REF" }, { channels: ["bank"], limit: 5 }],
  "payments.counts": () => [undefined],
  "payments.get": (b) => [{ paymentEventId: b.payments.allocated }, { paymentEventId: b.payments.unmatched }],
  "payments.retryPosting": (b) => [{ paymentEventId: b.payments.allocated }, { paymentEventId: b.payments.unmatched }],
  "payments.credentials.list": () => [undefined],
  "payments.credentials.history": () => [{ provider: "mpesa" }],
  "payments.credentials.set": () => [{ provider: "mpesa", credentials: { shortcode: "not valid" }, expectedVersion: 1, reason: "A tries" }],
  "payments.credentials.setEnabled": () => [{ provider: "mpesa", enabled: false, reason: "A tries" }],
  "payments.credentials.rotateCallbackSecret": () => [{ provider: "mpesa", reason: "A tries" }],
  "payments.initiateStk": (b) => [{ accountReference: b.accounts.account, phone: "254708374149", amount: 10_000n }],
  "payments.reverse": (b) => [{ paymentEventId: b.payments.allocated, reason: "A reverses B's payment" }],
  "payments.reconciliation.run": () => [{}, { day: "2020-01-01" }],
  "payments.reconciliation.runs": () => [{}, { from: "2020-01-01", to: "2999-01-01" }],
  "payments.reconciliation.get": (b) => [{ runId: b.payments.run }, { runId: b.payments.run, problemsOnly: true }],
  "payments.reconciliation.summary": () => [{}, { from: "2020-01-01" }],
  "payments.reconciliation.accept": () => [{ day: "2020-01-01", itemKey: `amount_mismatch:mpesa_c2b:${MARK}-REF1`, reason: "A accepts B's item" }],
  "payments.suspense.list": () => [{}],
  "payments.claims.list": () => [{}, { status: "all" }, { status: "resolved", limit: 5 }],
  "payments.claims.record": () => [{ transactionCode: `${MARK}-REF2`, accountNumber: "1001" }, { transactionCode: `${MARK}-NEW`, accountNumber: "NOSUCH" }],
  "payments.claims.confirm": (b) => [{ claimId: b.payments.claim, reason: "A confirms B's claim" }],
  "payments.claims.reject": (b) => [{ claimId: b.payments.claim, reason: "A rejects B's claim" }],
  "payments.statements.list": () => [undefined],
  "payments.statements.get": (b) => [{ batchId: b.payments.statement }],
  "payments.statements.stage": (b) => [{ batchId: b.payments.statement, fileId: "00000000-0000-4000-8000-000000000002" }],
  "payments.statements.preview": (b) => [{ batchId: b.payments.statement }],
  "payments.statements.commit": (b) => [{ batchId: b.payments.statement }],
  "payments.suspense.assign": (b) => [{ paymentEventId: b.payments.unmatched, accountId: b.billing.account, reason: "A assigns B's payment" }],
  "payments.suspense.reject": (b) => [{ paymentEventId: b.payments.unmatched, reason: "A rejects B's payment" }],
  "payments.receipts.record": () => [{ id: "00000000-0000-4000-8000-000000000001", channel: "cash", reference: "CANARY-1", amount: 100n, currency: "KES", accountNumber: "NOSUCH" }],
  "payments.receipts.requestCancellation": (b) => [{ paymentEventId: b.payments.allocated, reasonCode: "OTHER", note: "A cancels B's receipt" }],
  "billing.disconnections.disconnect": (b) => [{ id: "00000000-0000-4000-8000-0000000000a1", accountId: b.accounts.account, dial: 10, reason: "A disconnects B's account" }],
  "billing.disconnections.reconnect": (b) => [{ id: "00000000-0000-4000-8000-0000000000a2", accountId: b.accounts.account, dial: 10, reason: "A reconnects B's account" }],
  "billing.corrections.preview": (b) => [{ accountId: b.accounts.account, period: "2026-01" }],
  "billing.corrections.request": (b) => [{ accountId: b.accounts.account, period: "2026-01", reasonCode: "OTHER", note: "A asks about B's account" }],
  "billing.corrections.post": (b) => [{ id: "00000000-0000-4000-8000-0000000000a3", accountId: b.accounts.account, period: "2026-01" }],
  "billing.finalBills.list": (b) => [{}, { accountId: b.billing.account }, { status: "pending", period: "2026-01" }],
  "billing.finalBills.get": (b) => [{ id: b.billing.pending }],
  "billing.finalBills.issue": (b) => [{ id: b.billing.pending, dial: 10 }],
  "billing.finalBills.skip": (b) => [{ id: b.billing.pending, reason: "A skips B's final bill" }],
  "billing.cases.list": (b) => [{}, { accountId: b.billing.account }, { status: "open", kind: "illegal_consumption" }],
  "billing.cases.get": (b) => [{ caseId: b.billing.case }],
  "billing.cases.open": (b) => [{ kind: "unbilled_account", accountId: b.accounts.account, title: "A opens a case on B's account" }],
  "billing.cases.addEvidence": (b) => [{ caseId: b.billing.case, detail: "A adds evidence to B's case" }],
  "billing.cases.resolve": (b) => [{ caseId: b.billing.case, decision: "no_action", note: "A resolves B's case" }],
  "billing.cases.requestBackBilling": (b) => [{ caseId: b.billing.case, amount: 100n, note: "A asks about B's case" }],
  // The reporting engine (X-01, X-03): every published report as A, in every format, with a group-by of every dimension.
  "reports.list": () => [undefined],
  "reports.run": () => [
    ...reports.filter((r) => r.meta).map((r) => ({ key: r.key, params: {} })),
    ...reports.filter((r) => r.meta).map((r) => ({ key: r.key, params: { groupBy: r.meta!.columns.filter((c) => c.role === "dimension").map((c) => c.key) } })),
  ],
  "reports.export": () => reports.filter((r) => r.meta).flatMap((r) => [{ key: r.key, format: "csv" as const }, { key: r.key, format: "xlsx" as const }]),
  "billing.simulation.run": (b) => [
    { draft: { type: "uniform", content: { type: "uniform", rate: 100n } }, accountIds: [b.billing.account] },
    { draft: { type: "uniform", content: { type: "uniform", rate: 100n } }, categoryId: b.tariffs.category },
  ],
  "billing.balance": (b) => [{ accountId: b.billing.account }, { accountId: b.billing.account, asOf: "2026-12-31" }],
  "billing.statement": (b) => [{ accountId: b.billing.account }, { accountId: b.billing.account, from: "2026-01-01", to: "2026-12-31", limit: 10 }],
};

beforeAll(async () => {
  t = await startTestDatabase();
  ownerA = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
  await setEntitlements(t.app, tenants.a.id, [...MODULE_KEYS]);
  await setEntitlements(t.app, tenants.b.id, [...MODULE_KEYS]);
  b = await seedB();

  bIdentifiers = new Set([tenants.b.id]);
  for (const rows of Object.values(await snapshotB())) for (const row of rows) for (const id of row.match(UUID) ?? []) bIdentifiers.add(id);
  const bMembers = await t.admin.execute<{ user_id: string }>(sql`select user_id from auth.member where organization_id = ${tenants.b.id}`);
  for (const m of bMembers) bIdentifiers.add(m.user_id);
  // Identifiers A legitimately shares with B are not canaries.
  bIdentifiers.delete(tenants.a.id);
});
afterAll(() => t?.stop());

/** B identifiers in `text` that the caller did not send itself. */
function leaks(text: string, input: unknown): string[] {
  const sent = JSON.stringify(input ?? null, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  const found = [...new Set(text.match(UUID) ?? [])].filter((id) => bIdentifiers.has(id) && !sent.includes(id));
  if (text.includes(MARK) && !sent.includes(MARK)) found.push(MARK);
  return found;
}

/** The portal's customer-side procedures: a customer token (or an organization code), never a staff session. */
const customerSide = (path: string) => path.startsWith("portal.public.") || ["portal.me", "portal.signOut"].includes(path) || /^portal\.(bills|accounts|payments|pay|claim|readings|uploads|complaints)\./.test(path);

// NF-02: with two tenants seeded, every endpoint run as tenant A returns zero tenant B identifiers.
describe("isolation canary", () => {
  it("covers every endpoint", () => {
    expect(procedures().map((p) => p.path).sort()).toEqual(Object.keys(CALLS).sort());
  });

  it("seeded tenant B in every tenant table it can", async () => {
    const empty = Object.entries(await snapshotB()).filter(([, rows]) => rows.length === 0).map(([table]) => table);
    // Tables only the worker or Flowless fill, or that B's seed has no reason to touch.
    expect(empty.filter((table) => !["kernel.approval_decision", "kernel.consumer_receipt"].includes(table))).toEqual([]);
    // Every gis, work_orders, accounts (including the command log and the checklist) , tariffs and billing, metering, payments communications and migration table is covered ("the canary covers every table").
    expect(Object.keys(await snapshotB()).filter((table) => !table.startsWith("kernel.")).length).toBe(138);
  });

  it("returns no tenant B identifier from any endpoint, and changes nothing of B's", async () => {
    const before = await snapshotB();
    const caller = callerFor(t, ownerA);
    const found: string[] = [];
    for (const { path } of procedures()) {
      for (const input of CALLS[path]!(b)) {
        let text: string;
        try {
          text = JSON.stringify(superjson.serialize(await callPath(caller, path, input)).json ?? null);
        } catch (error) {
          text = error instanceof Error ? `${error.message} ${JSON.stringify((error as { cause?: unknown }).cause ?? null)}` : String(error);
        }
        for (const id of leaks(text, input)) found.push(`${path}(${JSON.stringify(input)}) leaked ${id}`);
      }
    }
    expect(found).toEqual([]);
    expect(await snapshotB()).toEqual(before);
  });

  it("would notice a leak: the same calls made as tenant B do return B's identifiers", async () => {
    const caller = callerFor(t, ownerB);
    const seen = new Set<string>();
    for (const path of [
      "hierarchy.areas",
      "exceptions.list",
      "notifications.list",
      "support.list",
      "integrations.apiKeys.list",
      "integrations.webhooks.list",
      "integrations.webhooks.deliveries.list",
      "audit.list",
      "workOrders.list",
      "workOrders.crews.list",
      "gis.nodes.list",
      "gis.dmas.list",
      "gis.logs.conditionFeed",
      "accounts.list",
      "accounts.customers.list",
      "accounts.servicePoints.list",
      "accounts.applications.list",
      "accounts.relocations.list",
      "tariffs.list",
      "tariffs.categories.list",
      "tariffs.chargeItems.list",
      "tariffs.invoiceTypes.list",
      "billing.documents.list",
      "billing.cycles.list",
      "billing.cases.list",
      "billing.finalBills.list",
      "metering.meters.list",
      "metering.readings.list",
      "metering.attempts.list",
      "metering.snapshots.list",
      "metering.handovers.list",
      "payments.queue",
      "communications.messages.list",
      "communications.fallback.list",
      "migration.batches.list",
    ]) {
      for (const id of leaks(JSON.stringify(superjson.serialize(await callPath(caller, path, undefined)).json), null)) seen.add(id);
    }
    // The data-quality findings are tenant data too: as B they do name B's own account and customer.
    for (const rule of DATA_QUALITY_RULE_KEYS.filter((r) => r !== "active_metered_no_meter")) {
      for (const id of leaks(JSON.stringify(superjson.serialize(await callPath(caller, "accounts.dataQuality.findings", { rule, limit: 200 })).json), null)) seen.add(id);
    }
    expect(seen).toContain(MARK);
    expect(seen).toContain(b.accounts.customer);
    expect([b.scheme, b.exception, b.notification, b.grant, b.workOrder, b.crew, b.gis.valve.id, b.gis.dma.id, b.gis.conditionLog, b.accounts.customer, b.accounts.account, b.accounts.child, b.accounts.servicePoint, b.accounts.application, b.accounts.relocation, b.tariffs.tariff, b.tariffs.category, b.tariffs.chargeItem, b.tariffs.invoiceType, b.billing.document, b.billing.cycle, b.billing.case, b.billing.pending, b.metering.meter, b.metering.reading, b.metering.attempt, b.metering.snapshot, b.metering.handover, b.communications.message, b.communications.fallback, b.migration.batch, b.integrations.key, b.integrations.endpoint, b.integrations.delivery].filter((id) => !seen.has(id))).toEqual([]);
    expect(bIdentifiers.size).toBeGreaterThan(10);
  });

  // Phase 9 P2: the customer-scope canary. A portal customer of A, even one whose link points at B's ids, sees and changes nothing of B.
  it("customer scope: a customer of A reaches nothing of B, and no staff procedure at all", async () => {
    const orgA = tenants.a.id;
    const identity = randomUUID();
    const { token, hash } = newSessionToken(orgA);
    await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${orgA}, '254700000555', now())`);
    // A forged link to B's customer and a claim-code link (which stands without a phone match) to B's account holder: RLS must hide both.
    const claim = randomUUID();
    await t.admin.execute(sql`insert into portal.claim_code (id, organization_id, customer_id, code_hash, reason, expires_at, created_by_user_id) values (${claim}, ${orgA}, ${b.accounts.customer}, ${"ee".repeat(32)}, 'no_phone', now() + interval '1 day', ${randomUUID()})`);
    await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via, claim_code_id) values (${orgA}, ${identity}, ${b.accounts.customer}, 'claim_code', ${claim})`);
    await t.admin.execute(sql`insert into portal.portal_session (organization_id, identity_id, token_hash, expires_at) values (${orgA}, ${identity}, ${hash}, now() + interval '1 day')`);
    const asCustomer = createCaller({ db: t.app, session: null, customerToken: token, clientIp: "10.9.9.9" });
    const before = await snapshotB();

    const me = await asCustomer.portal.me();
    expect(leaks(JSON.stringify(superjson.serialize(me).json), null)).toEqual([]);
    expect(me.customers).toEqual([]);
    expect(me.accounts).toEqual([]);

    // Phase 9 P3: aimed at B's account, bills, payments, requests and codes, every customer read finds nothing and every write changes nothing.
    const aimed: [string, unknown][] = [
      ["portal.bills.list", { accountId: b.billing.account }],
      ["portal.bills.get", { id: b.billing.document }],
      ["portal.bills.print", { id: b.billing.document }],
      ["portal.bills.statement", { accountId: b.billing.account }],
      ["portal.accounts.balance", { accountId: b.billing.account }],
      ["portal.payments.get", { id: b.payments.allocated }],
      ["portal.pay.initiate", { accountId: b.billing.account, amount: 10_000n, idempotencyKey: "canary-key-0002" }],
      ["portal.pay.status", { requestId: b.payments.allocated }],
      ["portal.bills.disputeReading", { id: randomUUID(), billId: b.billing.document, value: 1, photoFileId: randomUUID() }],
      ["portal.readings.submit", { id: randomUUID(), accountId: b.billing.account, value: 5 }],
      ["portal.readings.list", { accountId: b.billing.account }],
      ["portal.uploads.confirm", { id: b.portal.file }],
      ["portal.complaints.get", { id: b.portal.complaint }],
      ["portal.complaints.addNote", { id: b.portal.complaint, body: "Not mine" }],
      ["portal.complaints.create", { id: randomUUID(), category: "leak", accountId: b.billing.account, body: "Not my account" }],
    ];
    for (const [path, input] of aimed) {
      await expect(callPath(asCustomer, path, input), path).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    for (const path of ["portal.bills.list", "portal.payments.list", "portal.accounts.balance", "portal.readings.list", "portal.readings.meters", "portal.complaints.list"]) {
      const out = await callPath(asCustomer, path, undefined);
      expect(JSON.stringify(superjson.serialize(out).json) ?? "[]", path).toBe("[]");
    }
    // B's photo id is not announceable by A's customer, and A's customer cannot attach it to a reading.
    await expect(callPath(asCustomer, "portal.uploads.announce", { id: b.portal.file, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 10 })).rejects.toMatchObject({ code: "CONFLICT" });
    const claimed = await callPath(asCustomer, "portal.claim.submit", { transactionCode: "CANARYCODE1", accountNumber: b.accounts.accountNumber });
    expect(claimed).toMatchObject({ outcome: "not_found" });

    // B's token under A's organization id, and A's token under B's, are no sessions.
    const secret = b.portal.token.split("_")[2]!;
    await expect(createCaller({ db: t.app, session: null, customerToken: `pls_${orgA.replace(/-/g, "")}_${secret}` }).portal.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(createCaller({ db: t.app, session: null, customerToken: token.replace(orgA.replace(/-/g, ""), tenants.b.id.replace(/-/g, "")) }).portal.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Every other procedure answers a customer token with UNAUTHORIZED (staff) or does only its own work (public gateway calls need an organization code, not a session).
    const wrong: string[] = [];
    for (const { path } of procedures()) {
      if (path === "health" || customerSide(path)) continue;
      const input = CALLS[path]?.(b)[0];
      const code = await callPath(asCustomer, path, input).then(
        () => "OK",
        (e: { code?: string }) => e.code ?? "ERROR",
      );
      if (code !== "UNAUTHORIZED") wrong.push(`${path}: ${code}`);
    }
    expect(wrong).toEqual([]);

    // Signing out everywhere ends A's sessions only.
    await asCustomer.portal.signOut({ everywhere: true });
    await expect(asCustomer.portal.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const after = await snapshotB();
    expect(after).toEqual(before);
    // B's own customer still signs in with B's own token.
    const own = await createCaller({ db: t.app, session: null, customerToken: b.portal.token }).portal.me();
    expect(own.customers.map((c) => c.id)).toContain(b.accounts.customer);
  });

  it("returns nothing of tenant B from any report", async () => {
    // Calls above made A rows that cite B's opaque ids (A supplied them: a case on "B's account", a cycle on "B's route"). Those are A's data.
    const own = await withTenant(t.app, tenants.a.id, (tx) =>
      tx.execute<{ id: string }>(sql`
        select account_id::text as id from billing.revenue_case union select account_id::text from billing.cycle_account union select route_id::text from billing.cycle
        union select account_id::text from billing.document union select account_id::text from billing.ledger_entry`),
    );
    const ownIds = new Set(own.map((r) => r.id));
    for (const report of reports) {
      const rows = await withTenant(t.app, tenants.a.id, async (tx) => {
        expect(await reportPublishProblems(tx, report.query(report.params.parse({})))).toEqual([]);
        return tx.execute(report.query(report.params.parse({})));
      });
      expect({ report: report.key, leaks: leaks(JSON.stringify(rows), null).filter((id) => !ownIds.has(id)) }).toEqual({ report: report.key, leaks: [] });
    }
  });
});
