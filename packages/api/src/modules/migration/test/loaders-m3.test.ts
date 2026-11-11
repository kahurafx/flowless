import { withTenant } from "@flowless/db";
import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { runJobs } from "../../../kernel/jobs";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, sessionOf, type Member } from "../../../test-support";
import { jobs } from "../../../wiring";
import { metersWithoutBaseline } from "../../metering";
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

/*
 * Phase 8 M3: the loaders for accounts and service points (Accounts) and meters and last readings (Metering), run
 * through the pipeline with the sample CSV set, on top of the M2 entities.
 */

let t: TestDatabase;
let owner: Member;
let ownerB: Member;
const memory = createMemoryStorage();
const as = (m: Member) => createCaller({ db: t.app, session: sessionOf(m), storage: memory.storage });
const A = (): PipelineContext => ({ organizationId: tenants.a.id, withTenant: (fn) => withTenant(t.app, tenants.a.id, fn) });
const B = (): PipelineContext => ({ organizationId: tenants.b.id, withTenant: (fn) => withTenant(t.app, tenants.b.id, fn) });

beforeAll(async () => {
  t = await startTestDatabase();
  await setEntitlements(t.app, tenants.a.id, ["migration", "accounts", "tariffs", "metering"]);
  await setEntitlements(t.app, tenants.b.id, ["migration", "accounts"]);
  owner = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
});
afterAll(() => t?.stop());

const BASE = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts"] as const;
const LATER = ["accounts", "service_points", "meters", "last_readings"] as const;
const sample = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/sample/${name}.csv`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const csv = (header: string[], body: string[][]) => text([header, ...body].map((r) => r.join(",")).join("\r\n") + "\r\n");
const files = (names: readonly string[]) => Object.fromEntries(names.map((e) => [`${e}.csv`, sample(e)]));

async function upload(m: Member, batchId: string, fileName: string, bytes: Uint8Array) {
  const id = randomUUID();
  const caller = as(m);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
}

async function prepare(fileSet: Record<string, Uint8Array>, name: string, m = owner, ctx = A()) {
  const batchId = randomUUID();
  await as(m).migration.batches.create({ id: batchId, name, tier: "A" });
  for (const [fileName, bytes] of Object.entries(fileSet)) await upload(m, batchId, fileName, bytes);
  await stageBatch(ctx, memory.storage, batchId);
  await as(m).migration.batches.validate({ batchId });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  const dry = await as(m).migration.batches.dryRun({ batchId });
  return { batchId, dry };
}

async function commit(batchId: string, m = owner) {
  await as(m).migration.batches.commit({ batchId, allowErrors: false });
  expect(await runJobs(t.app, jobs)).toMatchObject({ failed: 0 });
  return as(m).migration.batches.get({ batchId });
}

const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => t.admin.execute<T>(q);
const count = async (table: string, where = sql`true`) => (await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)} where organization_id = ${tenants.a.id} and ${where}`))[0]!.n;
const messages = async (batchId: string) => (await as(owner).migration.errors.list({ batchId })).map((e) => `${e.column ?? ""}|${e.message}`);
const mapped = async (entity: string, legacy: string) => (await rows<{ id: string }>(sql`select flowless_id as id from migration.legacy_map where entity = ${entity} and legacy_id = ${legacy} and rolled_back_at is null and organization_id = ${tenants.a.id}`))[0]!.id;

describe("accounts, service points, meters and last readings through the pipeline (Q-03, Q-05, Q-07, Q-08)", () => {
  let base: string;
  let later: string;

  it("offers the new templates only while the owning module is licensed", async () => {
    const a = (await as(owner).migration.templates.list()).map((x) => x.entity);
    expect(a).toEqual(["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "meters", "last_readings", "reading_history", "parallel_run_legacy"]);
    // Accounts without Metering or Billing: accounts and service points, no meter entities.
    expect((await as(ownerB).migration.templates.list()).map((x) => x.entity)).toEqual(["hierarchy", "customers", "contacts", "accounts", "service_points", "parallel_run_legacy"]);
    await expect(as(ownerB).migration.templates.download({ entity: "meters" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const csvOut = await as(owner).migration.templates.download({ entity: "last_readings" });
    expect(csvOut.csv).toContain("legacy_id,meter_legacy_id,value,read_at,quality,voided");
  });

  it("imports the earlier entities, then the four new ones in dependency order", async () => {
    const first = await prepare(files(BASE), "Base");
    base = first.batchId;
    expect((await commit(base)).status).toBe("committed");

    const { batchId, dry } = await prepare(files(LATER), "Accounts and meters");
    later = batchId;
    expect(dry.entities.map((e) => [e.entity, e.total, e.wouldCreate, e.errors])).toEqual([["accounts", 6, 6, 0], ["service_points", 6, 6, 0], ["meters", 6, 6, 0], ["last_readings", 5, 5, 0]]);
    const view = await commit(later);
    expect(view.status).toBe("committed");
    expect(view.counts.map((c) => [c.entity, c.committed])).toEqual([["accounts", 6], ["service_points", 6], ["meters", 6], ["last_readings", 5]]);

    // Accounts keep their numbers and land in their legacy state, with the original opening date.
    const accounts = await rows<{ number: string; commercial_status: string; service_status: string; reason: string | null; opened: string; parent: string | null; category: string | null; cmd_kind: string; cmd_source: string; points_to_command: boolean }>(sql`
      select a.number, a.commercial_status, a.service_status, a.service_status_reason as reason, to_char(a.opened_at, 'YYYY-MM-DD') as opened, p.number as parent, c.code as category,
             k.kind as cmd_kind, k.source as cmd_source, (a.status_command_id = k.id) as points_to_command
        from accounts.account a left join accounts.account p on p.id = a.parent_account_id
        left join tariffs.category c on c.id = a.category_id
        join accounts.account_command k on k.account_id = a.id where a.organization_id = ${tenants.a.id} order by a.number`);
    expect(accounts.map((a) => [a.number, a.commercial_status, a.service_status, a.opened, a.parent, a.category])).toEqual([
      ["1008", "ACTIVE", "CONNECTED", "2019-04-15", null, "dom_metered"],
      ["1009", "ACTIVE", "CONNECTED", "2020-08-15", null, "dom_metered"],
      ["1010", "DORMANT", "DISCONNECTED", "2021-01-10", null, "kiosk_vendor"],
      ["1011", "TERMINATED", "DISCONNECTED", "2018-02-01", null, "comm_metered"],
      ["1012", "ACTIVE", "CONNECTED", "2022-05-05", "1008", "dom_metered"],
      ["1013", "NEW", "DISCONNECTED", "2024-03-01", null, "dom_metered"],
    ]);
    expect(accounts.every((a) => a.cmd_kind === "import" && a.cmd_source === "import" && a.points_to_command)).toBe(true);
    expect(accounts.find((a) => a.number === "1010")!.reason).toBe("Seasonal closure");
    // No activation, application or counter use: the counter was never touched.
    expect(await count("accounts.account_counter")).toBe(0);
    expect(await count("accounts.activation_check")).toBe(0);
    expect(await count("accounts.account_holder")).toBe(6);

    const points = await rows<{ legacy: string; status: string; scheme: string | null; zone: string | null; dma: string | null; route: string | null; number: string }>(sql`
      select m.legacy_id as legacy, s.connection_status as status, sc.code as scheme, z.code as zone, d.code as dma, r.code as route, a.number
        from migration.legacy_map m join accounts.service_point s on s.id::text = m.flowless_id join accounts.account a on a.id = s.account_id
        left join kernel.area sc on sc.id = s.scheme_id left join kernel.area z on z.id = s.zone_id left join kernel.area d on d.id = s.dma_id left join kernel.route r on r.id = s.route_id
       where m.entity = 'service_points' and m.organization_id = ${tenants.a.id} order by m.legacy_id`);
    expect(points.map((p) => [p.legacy, p.number, p.status, p.scheme, p.zone, p.dma, p.route])).toEqual([
      ["SP1", "1008", "CONNECTED", "KWS", "KWS-Z1", "KWS-D1", "KW-R01"],
      ["SP2", "1009", "CONNECTED", "KWS", "KWS-Z2", null, "KW-R02"],
      ["SP3", "1010", "DISCONNECTED", "KWS", "KWS-Z1", null, "KW-R01"],
      ["SP4", "1011", "DECOMMISSIONED", "KWS", "KWS-Z1", null, "KW-R01"],
      ["SP5", "1012", "CONNECTED", "KWS", "KWS-Z1", "KWS-D1", "KW-R01"],
      ["SP6", "1013", "PLANNED", "KWS", "KWS-Z2", null, "KW-R02"],
    ]);

    // Meters: an installed meter is a meter plus an open installation; a removed one has a closed installation.
    const meters = await rows<{ serial: string; status: string; model: string; installed: string | null; removed: string | null; sp: string | null }>(sql`
      select mt.serial, mt.status, mt.model, to_char(i.installed_at, 'YYYY-MM-DD') as installed, to_char(i.removed_at, 'YYYY-MM-DD') as removed, i.service_point_id::text as sp
        from metering.meter mt left join metering.installation i on i.meter_id = mt.id where mt.organization_id = ${tenants.a.id} order by mt.serial`);
    expect(meters.map((m) => [m.serial, m.status, m.installed, m.removed])).toEqual([
      ["KW-0001", "installed", "2019-04-20", null],
      ["KW-0002", "installed", "2020-08-20", null],
      ["KW-0003", "installed", "2022-05-10", null],
      ["KW-0004", "disposed", "2018-03-01", "2020-06-30"],
      ["KW-0005", "in_stock", null, null],
      ["KW-0006", "installed", "2021-01-15", null],
    ]);
    expect(meters.find((m) => m.serial === "KW-0001")!.sp).toBe(await mapped("service_points", "SP1"));
    const events = await rows<{ source: string }>(sql`select distinct source from metering.meter_event where organization_id = ${tenants.a.id}`);
    expect(events).toEqual([{ source: "import" }]);

    // Last readings: source import with the original date, valid and cleared (trusted baseline) or voided.
    const readings = await rows<{ legacy: string; value: string; read: string; source: string; status: string; cleared: boolean; flags: string[]; quality: string }>(sql`
      select m.legacy_id as legacy, r.value::text, to_char(r.read_at, 'YYYY-MM-DD') as read, r.source, s.status, s.cleared, r.flags, r.quality
        from migration.legacy_map m join metering.reading r on r.id::text = m.flowless_id
        join lateral (select status, cleared from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where m.entity = 'last_readings' and m.organization_id = ${tenants.a.id} order by m.legacy_id`);
    expect(readings.map((r) => [r.legacy, r.value, r.read, r.source, r.status, r.cleared, r.quality])).toEqual([
      ["R1", "18420", "2024-06-28", "import", "valid", true, "good"],
      ["R2", "9210", "2024-06-30", "import", "valid", true, "doubtful"],
      ["R3", "310", "2024-06-29", "import", "valid", true, "good"],
      ["R4", "4400", "2020-06-30", "import", "valid", true, "good"],
      ["R5", "9000", "2024-05-30", "import", "voided", false, "good"],
    ]);
    expect(readings.every((r) => r.flags.length === 0)).toBe(true);
    // The voided reading is not a baseline: the meters that have no trusted last reading are still findable (Q-08).
    const none = await withTenant(t.app, tenants.a.id, (tx) => metersWithoutBaseline(tx));
    expect(none).toEqual([{ meterId: await mapped("meters", "M6"), servicePointId: await mapped("service_points", "SP3"), accountId: await mapped("accounts", "A3") }]);
    expect(await rows(sql`select type, title from kernel.exception where organization_id = ${tenants.a.id}`)).toEqual([]);

    // Audited as an import; every event the import wrote is replay-only; nothing was notified.
    expect(await count("kernel.audit_log", sql`source = 'import' and action in ('accounts.account_create','accounts.service_point_create','metering.meter_register','metering.meter_install','metering.reading_record')`)).toBe(6 + 6 + 6 + 5 + 5);
    expect(await count("kernel.outbox_event", sql`type like 'accounts.%' or type like 'metering.%' or type like 'tariffs.%'`)).toBeGreaterThan(30);
    expect(await count("kernel.outbox_event", sql`not replay_only and (type like 'accounts.%' or type like 'metering.%')`)).toBe(0);
    expect(await count("kernel.notification")).toBe(0);
  });

  it("is idempotent on the legacy id: the same files again create nothing", async () => {
    const before = [await count("accounts.account"), await count("accounts.service_point"), await count("metering.meter"), await count("metering.reading"), await count("kernel.outbox_event")];
    const { batchId, dry } = await prepare(files(LATER), "Again");
    expect(dry.totals).toEqual({ wouldCreate: 0, wouldSkipAlreadyImported: 23, errors: 0 });
    const view = await commit(batchId);
    expect(view.status).toBe("committed");
    expect(view.counts.every((c) => c.committed === 0 && c.skipped === c.total)).toBe(true);
    expect([await count("accounts.account"), await count("accounts.service_point"), await count("metering.meter"), await count("metering.reading"), await count("kernel.outbox_event")]).toEqual(before);
  });

  it("refuses a rollback while other records use the batch's records, naming each with its reason", async () => {
    const a1 = await mapped("accounts", "A1");
    const hand = await as(owner).accounts.servicePoints.create({ accountId: a1, address: "Added by hand" });
    const m1 = await mapped("meters", "M1");
    const newer = await as(owner).metering.readings.record({ meterId: m1, value: 18500, readAt: new Date(Date.now() - 3_600_000), source: "technician" });
    await expect(as(owner).migration.batches.rollback({ batchId: later, reason: "Wrong cut-off" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/R1 \(later readings of this meter were taken after the import\)/),
    });
    await as(owner).metering.readings.void({ readingId: newer.reading.id, reason: "Test reading" });
    await expect(as(owner).migration.batches.rollback({ batchId: later, reason: "Wrong cut-off" })).rejects.toMatchObject({
      message: expect.stringMatching(/A1 \(service points, applications or other records that were not part of this import still use this account\)/),
    });
    // Nothing was kept of the refused rollbacks.
    expect(await count("accounts.account")).toBe(6);
    await t.admin.transaction(async (x) => {
      await x.execute(sql`select set_config('flowless.import_rollback', 'on', true)`);
      await x.execute(sql`delete from accounts.service_point where id = ${hand.id}`);
    });
  });

  it("rolls back the later entities: voids readings, disposes meters, removes service points and accounts", async () => {
    const result = await as(owner).migration.batches.rollback({ batchId: later, reason: "Wrong cut-off date" });
    expect(result.removed).toBe(23);
    expect(await count("accounts.account")).toBe(0);
    expect(await count("accounts.account_command")).toBe(0);
    expect(await count("accounts.account_holder")).toBe(0);
    expect(await count("accounts.service_point")).toBe(0);
    // Readings and meters are append-only: voided and disposed, still there.
    expect(await count("metering.reading")).toBe(6);
    const states = await rows<{ status: string; n: number }>(sql`
      select s.status, count(*)::int as n from metering.reading r join lateral (select status from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.organization_id = ${tenants.a.id} group by s.status`);
    expect(states).toEqual([{ status: "voided", n: 6 }]);
    expect(await count("metering.meter", sql`status = 'disposed'`)).toBe(6);
    expect(await count("metering.installation", sql`removed_at is null`)).toBe(0);
    // The earlier batch is untouched, and the rolled-back legacy ids are free again.
    expect(await count("accounts.customer")).toBe(4);
    expect(await count("migration.legacy_map", sql`entity = 'accounts' and rolled_back_at is null`)).toBe(0);
    expect(await count("accounts.account_command")).toBe(0);
  });

  it("imports again after the rollback: the retired meters are taken back, nothing fails on the serials", async () => {
    const { batchId, dry } = await prepare(files(LATER), "After rollback");
    if (dry.totals.errors) console.log(await messages(batchId));
    expect(dry.totals).toMatchObject({ wouldCreate: 23, errors: 0 });
    const view = await commit(batchId);
    expect(view.status).toBe("committed");
    expect(await count("metering.meter")).toBe(6);
    expect(await count("metering.meter", sql`status = 'installed'`)).toBe(4);
    expect(await count("accounts.account")).toBe(6);
    const valid = await rows<{ n: number }>(sql`
      select count(*)::int as n from metering.reading r join lateral (select status, cleared from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.organization_id = ${tenants.a.id} and s.status = 'valid' and s.cleared`);
    expect(valid[0]!.n).toBe(4);
    later = batchId;
  });

  it("refuses to roll back an account whose status changed after the import", async () => {
    const a6 = await mapped("accounts", "A6");
    await as(owner).accounts.markPendingPayment({ accountId: a6, reason: "Connection invoice issued" });
    await expect(as(owner).migration.batches.rollback({ batchId: later, reason: "Again" })).rejects.toMatchObject({
      message: expect.stringMatching(/A6 \(its status or details changed since the import/),
    });
    expect(await count("accounts.account")).toBe(6);
  });
});

describe("validation of the new entities", () => {
  it("explains each problem with the column and the value, across references to other entities", async () => {
    await as(owner).metering.meters.register({ serial: "KW-9999", dialDigits: 5 });
    await as(owner).accounts.create({ customerId: (await as(owner).accounts.customers.create({ type: "person", name: "Hand made" })).id });
    const { batchId, dry } = await prepare(
      {
        "accounts.csv": csv(["legacy_id", "account_number", "customer_legacy_id", "category_legacy_id", "parent_account_legacy_id", "commercial_status", "service_status", "service_status_reason", "opened_date", "membership_class"], [
          ["X1", "3001", "C1", "", "", "Mystery", "", "", "", ""],
          ["X2", "3002", "NOPE", "", "", "active", "", "", "", ""],
          ["X3", "3003", "C1", "ZZZ", "", "active", "", "", "", ""],
          ["X4", "3004", "C1", "", "QQQ", "active", "", "", "", ""],
          ["X5", "3005", "C1", "", "", "new", "connected", "", "", ""],
          ["X6", "3006", "C1", "", "", "active", "maybe", "", "", ""],
          ["X7", "30 07", "C1", "", "", "active", "", "", "", ""],
          ["X8", "3008", "C1", "", "", "active", "", "", "2999-01-01", ""],
          ["X9", "3009", "C1", "", "", "active", "", "", "", "gold"],
          ["X10", "1008", "C1", "", "", "active", "", "", "", ""],
        ]),
        "service_points.csv": csv(["legacy_id", "account_legacy_id", "address", "scheme_legacy_id", "zone_legacy_id", "dma_legacy_id", "route_legacy_id", "connection_status", "latitude", "longitude"], [
          ["S1", "NOPE", "Somewhere", "", "", "", "", "connected", "", ""],
          ["S2", "A1", "Somewhere", "NOPE", "", "", "", "connected", "", ""],
          ["S3", "A1", "Somewhere", "", "", "", "", "sleeping", "", ""],
          ["S4", "A1", "Somewhere", "", "", "", "", "connected", "95", "10"],
          ["S5", "A1", "Somewhere", "", "", "", "", "connected", "1", ""],
        ]),
        "meters.csv": csv(["legacy_id", "serial", "model", "dial_digits", "status", "service_point_legacy_id", "installed_at", "removed_at"], [
          ["N1", "S-1", "", "5", "installed", "", "", ""],
          ["N2", "S-2", "", "5", "installed", "SP-NOPE", "2020-01-01", ""],
          ["N3", "S-3", "", "13", "in_stock", "", "", ""],
          ["N4", "S-4", "", "5", "broken", "", "", ""],
          ["N5", "S-5", "", "5", "in_stock", "SP1", "2020-01-01", ""],
          ["N6", "S-6", "", "5", "installed", "SP1", "2020-01-01", "2021-01-01"],
          ["N7", "KW-9999", "", "5", "in_stock", "", "", ""],
          ["N8", "S-8", "", "5", "replaced", "", "", ""],
          ["N9", "S-9", "", "5", "disposed", "SP1", "2020-05-01", "2020-04-01"],
          ["N10", "S-10", "", "3", "in_stock", "", "", ""],
        ]),
        "last_readings.csv": csv(["legacy_id", "meter_legacy_id", "value", "read_at", "quality", "voided"], [
          ["L1", "NOPE", "10", "2024-01-01", "", ""],
          ["L2", "M1", "-5", "2024-01-01", "", ""],
          ["L3", "M1", "12.5", "2024-01-01", "", ""],
          ["L4", "N10", "1000", "2024-01-01", "", ""],
          ["L8", "M1", "100000", "2024-01-01", "", ""],
          ["L5", "M1", "10", "01/13/2024", "", ""],
          ["L6", "M1", "10", "2024-01-01", "shaky", ""],
          ["L7", "M1", "10", "2024-01-01", "", "perhaps"],
        ]),
      },
      "Bad rows",
      owner,
    );
    expect(dry.totals.errors).toBeGreaterThan(20);
    const all = await messages(batchId);
    const has = (re: RegExp) => expect(all.some((m) => re.test(m)), `${re} in:\n${all.join("\n")}`).toBe(true);
    has(/^commercial_status\|commercial_status "Mystery" is not a known status; use new\/applied/);
    has(/^customer_legacy_id\|Customer "NOPE" is not in this batch and was not imported before/);
    has(/^category_legacy_id\|Category "ZZZ" is not in this batch and was not imported before/);
    has(/^parent_account_legacy_id\|Parent account "QQQ" is not in this batch and was not imported before/);
    has(/^service_status\|A NEW account cannot have its service connected/);
    has(/^service_status\|service_status "maybe" is not a known status/);
    has(/^account_number\|account_number "30 07" may hold only letters, digits/);
    has(/^opened_date\|opened_date is in the future/);
    has(/^membership_class\|A membership class belongs to a child account/);
    has(/^account_number\|Account number 1008 is already used by another account/);
    has(/^account_legacy_id\|Account "NOPE" is not in this batch and was not imported before/);
    has(/^scheme_legacy_id\|Scheme "NOPE" is not in the hierarchy/);
    has(/^connection_status\|connection_status "sleeping" is not a known status/);
    has(/^latitude\|latitude "95" is not a number between -90 and 90/);
    has(/^(latitude|longitude)\|Give both latitude and longitude, or neither/);
    has(/^service_point_legacy_id\|An installed meter needs its service point/);
    has(/^installed_at\|An installed meter needs installed_at/);
    has(/^service_point_legacy_id\|Service point "SP-NOPE" is not in this batch and was not imported before/);
    has(/^dial_digits\|dial_digits "13" must be a whole number from 1 to 12/);
    has(/^status\|status "broken" is not a known meter status/);
    has(/^status\|A meter with a service point and no removed_at is installed, not "in_stock"/);
    has(/^removed_at\|An installed meter has not been removed/);
    has(/^serial\|A meter with serial KW-9999 is already in the register/);
    has(/^status\|A meter that was never installed cannot be replaced/);
    has(/^removed_at\|removed_at is before installed_at/);
    has(/^meter_legacy_id\|Meter "NOPE" is not in this batch and was not imported before/);
    has(/^value\|value "-5" is not a whole number of zero or more/);
    has(/^value\|value "12.5" is not a whole number of zero or more/);
    has(/^value\|A 3-digit dial cannot show 1000/);
    has(/^value\|A 5-digit dial cannot show 100000/);
    has(/^read_at\|read_at "01\/13\/2024" is not a date/);
    has(/^quality\|quality "shaky" is not valid/);
    has(/^voided\|voided "perhaps" is not yes or no/);
  });
});

describe("unlicensed modules", () => {
  it("does not stage meter entities for an organization without Metering, and the accounts loader works without Billing or Metering", async () => {
    const batchId = randomUUID();
    await as(ownerB).migration.batches.create({ id: batchId, name: "No metering", tier: "A" });
    await upload(ownerB, batchId, "customers.csv", sample("customers"));
    await upload(ownerB, batchId, "accounts.csv", sample("accounts"));
    await upload(ownerB, batchId, "meters.csv", sample("meters"));
    await stageBatch(B(), memory.storage, batchId);
    const view = await as(ownerB).migration.batches.get({ batchId });
    expect(view.counts.map((c) => c.entity).sort()).toEqual(["accounts", "customers"]);
    const problems = (await as(ownerB).migration.errors.list({ batchId })).map((e) => e.message).join("\n");
    expect(problems).toMatch(/meters/i);
  });
});
