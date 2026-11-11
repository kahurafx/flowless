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
import { stageBatch } from "../stage";
import type { PipelineContext } from "../store";

/*
 * Phase 8 M2: the real loaders for the hierarchy (kernel), categories, tariffs and charge items (Tariffs), and
 * customers and contacts (Accounts), run through the pipeline with the sample CSV set in `fixtures/sample`.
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
  await setEntitlements(t.app, tenants.a.id, ["migration", "accounts", "tariffs"]);
  await setEntitlements(t.app, tenants.b.id, ["migration", "accounts"]);
  owner = await addMember(t, tenants.a.id, "owner");
  ownerB = await addMember(t, tenants.b.id, "owner");
});
afterAll(() => t?.stop());

const SAMPLE = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts"] as const;
const sample = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/sample/${name}.csv`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);

async function upload(m: Member, batchId: string, fileName: string, bytes: Uint8Array) {
  const id = randomUUID();
  const caller = as(m);
  const { upload: up } = await caller.files.announce({ id, subjectKind: "import_batch", subjectId: batchId, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
  memory.putBytes(up!.url.replace("memory://", ""), bytes);
  expect((await caller.files.confirm({ id })).problem).toBeNull();
}

async function newBatch(m: Member, name: string) {
  const id = randomUUID();
  await as(m).migration.batches.create({ id, name, tier: "A" });
  return id;
}

/** Upload files, stage, validate and dry-run. */
async function prepare(files: Record<string, Uint8Array>, name = "Legacy", m = owner, ctx = A()) {
  const batchId = await newBatch(m, name);
  for (const [fileName, bytes] of Object.entries(files)) await upload(m, batchId, fileName, bytes);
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

const sampleFiles = () => Object.fromEntries(SAMPLE.map((e) => [`${e}.csv`, sample(e)]));
const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => t.admin.execute<T>(q);
const count = async (table: string, where = sql`true`) => (await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)} where organization_id = ${tenants.a.id} and ${where}`))[0]!.n;
const messages = async (batchId: string) => (await as(owner).migration.errors.list({ batchId })).map((e) => `${e.column ?? ""}|${e.message}`);

describe("the first loaders through the pipeline (Q-01 to Q-07)", () => {
  let first: string;

  it("offers templates only for licensed modules and describes every column", async () => {
    const listA = await as(owner).migration.templates.list();
    expect(listA.map((x) => x.entity)).toEqual(["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "parallel_run_legacy"]);
    const tariffs = listA.find((x) => x.entity === "tariffs")!;
    expect(tariffs.columns[0]).toMatchObject({ key: "legacy_id", required: true });
    expect(tariffs.columns.find((c) => c.key === "bands")).toMatchObject({ required: false, example: expect.stringContaining("0-6=") });
    expect(tariffs.columns.every((c) => c.label && (c.key === "legacy_id" || c.example !== null))).toBe(true);
    const csv = await as(owner).migration.templates.download({ entity: "contacts" });
    expect(csv.csv).toContain("legacy_id,customer_legacy_id,channel,value,kind,is_primary");
    // Tenant B has no Tariffs: its entities are not offered.
    expect((await as(ownerB).migration.templates.list()).map((x) => x.entity)).toEqual(["hierarchy", "customers", "contacts", "accounts", "service_points", "parallel_run_legacy"]);
    await expect(as(ownerB).migration.templates.download({ entity: "tariffs" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("imports the sample set in dependency order and writes every record through the owning module", async () => {
    const { batchId, dry } = await prepare(sampleFiles(), "Kahawa West legacy");
    first = batchId;
    expect(dry.entities.map((e) => [e.entity, e.total, e.wouldCreate, e.errors])).toEqual([
      ["hierarchy", 6, 6, 0],
      ["categories", 3, 3, 0],
      ["tariffs", 4, 4, 0],
      ["charge_items", 3, 3, 0],
      ["customers", 4, 4, 0],
      ["contacts", 6, 6, 0],
    ]);
    const view = await commit(batchId);
    expect(view.status).toBe("committed");
    expect(view.counts.map((c) => [c.entity, c.committed])).toEqual([["hierarchy", 6], ["categories", 3], ["tariffs", 4], ["charge_items", 3], ["customers", 4], ["contacts", 6]]);

    // Hierarchy: parent links by legacy id; routes carry their area.
    const areas = await rows<{ code: string; level: string; parent: string | null }>(sql`select a.code, a.level, p.code as parent from kernel.area a left join kernel.area p on p.id = a.parent_id where a.organization_id = ${tenants.a.id} order by a.code`);
    expect(areas).toEqual([
      { code: "KWS", level: "scheme", parent: null },
      { code: "KWS-D1", level: "dma", parent: "KWS-Z1" },
      { code: "KWS-Z1", level: "zone", parent: "KWS" },
      { code: "KWS-Z2", level: "zone", parent: "KWS" },
    ]);
    const routes = await rows<{ code: string; area: string }>(sql`select r.code, a.code as area from kernel.route r join kernel.area a on a.id = r.area_id where r.organization_id = ${tenants.a.id} order by r.code`);
    expect(routes).toEqual([{ code: "KW-R01", area: "KWS-Z1" }, { code: "KW-R02", area: "KWS-Z2" }]);

    // Tariffs: two versions of one tariff (any number of bands), money exact in minor units.
    const tariffs = await rows<{ name: string; type: string; versions: number }>(sql`select t.name, t.type, count(v.id)::int as versions from tariffs.tariff t join tariffs.tariff_version v on v.tariff_id = t.id where t.organization_id = ${tenants.a.id} group by t.name, t.type order by t.name`);
    expect(tariffs).toEqual([
      { name: "Commercial metered", type: "uniform", versions: 1 },
      { name: "Domestic metered", type: "increasing_block", versions: 2 },
      { name: "Kiosk vendor flat", type: "flat_rate", versions: 1 },
    ]);
    const bands = await rows<{ rate: string }>(sql`select l.rate::text from tariffs.tariff_version_line l join tariffs.tariff_version v on v.id = l.version_id where v.effective_from = '2024-07-01' and v.organization_id = ${tenants.a.id} order by l.rate`);
    expect(bands.map((b) => b.rate)).toEqual(["5800", "12500", "17000", "24000"]);
    const first2023 = await rows<{ rate: string }>(sql`select l.rate::text from tariffs.tariff_version_line l join tariffs.tariff_version v on v.id = l.version_id where v.effective_from = '2023-07-01' and v.organization_id = ${tenants.a.id}`);
    expect(first2023.map((r) => r.rate).sort()).toEqual(["119".padEnd(5, "0").slice(0, 0) + "11900", "16200", "21000", "350000", "5300"].sort());
    expect(await count("tariffs.category_assignment")).toBe(3);
    const items = await rows<{ code: string; amount: string | null }>(sql`select i.code, a.amount::text from tariffs.charge_item i left join tariffs.charge_item_amount a on a.charge_item_id = i.id where i.organization_id = ${tenants.a.id} and i.code in ('reconn_penalty','sewer_levy','usage_legacy') order by i.code`);
    expect(items).toEqual([{ code: "reconn_penalty", amount: "500000" }, { code: "sewer_levy", amount: "12050" }, { code: "usage_legacy", amount: null }]);

    // Customers and contacts: normalised phones, placeholders flagged, one primary real phone per customer.
    const contacts = await rows<{ legacy: string; value: string; normalized: string | null; is_placeholder: boolean; is_primary: boolean }>(
      sql`select m.legacy_id as legacy, c.value, c.normalized, c.is_placeholder, c.is_primary from migration.legacy_map m join accounts.customer_contact c on c.id::text = m.flowless_id where m.entity = 'contacts' and m.organization_id = ${tenants.a.id} order by m.legacy_id`,
    );
    expect(contacts.map((c) => [c.legacy, c.normalized, c.is_placeholder, c.is_primary])).toEqual([
      ["P1", "254712345678", false, true],
      ["P2", "254722000111", false, false],
      ["P3", "wanjiru.kamau@example.co.ke", false, true],
      ["P4", "254733456789", false, true],
      ["P5", null, true, false],
      ["P6", null, true, false],
    ]);
    const org = await rows<{ registration_number: string; type: string }>(sql`select registration_number, type from accounts.customer where name = 'Kahawa Primary School' and organization_id = ${tenants.a.id}`);
    expect(org[0]).toEqual({ registration_number: "CPR201512345", type: "organization" });

    // Audited as an import, by the person who ran it; no billing, no notifications.
    expect(await count("kernel.audit_log", sql`source = 'import' and action in ('hierarchy.create_area','tariffs.tariff_create','tariffs.category_assign','accounts.customer_create','accounts.contact_add')`)).toBe(4 + 3 + 3 + 4 + 6 + 0);
    expect(await count("kernel.notification")).toBe(0);
  });

  it("is idempotent: the same files in a new batch create nothing and the dry run says already imported", async () => {
    const imported = () => count("kernel.audit_log", sql`source = 'import'`);
    const before = [await imported(), await count("accounts.customer"), await count("tariffs.tariff_version"), await count("kernel.area")];
    const { batchId, dry } = await prepare(sampleFiles(), "Same files again");
    expect(dry.totals).toEqual({ wouldCreate: 0, wouldSkipAlreadyImported: 26, errors: 0 });
    const view = await commit(batchId);
    expect(view.status).toBe("committed");
    expect(view.counts.every((c) => c.committed === 0 && c.skipped === c.total)).toBe(true);
    expect([await imported(), await count("accounts.customer"), await count("tariffs.tariff_version"), await count("kernel.area")]).toEqual(before);
  });

  it("refuses a rollback while other records use what the batch made, with the reasons", async () => {
    const zone = (await rows<{ id: string }>(sql`select id from kernel.area where code = 'KWS-Z2' and organization_id = ${tenants.a.id}`))[0]!.id;
    const manual = await as(owner).hierarchy.createArea({ level: "dma", code: "MAN-D1", name: "Added by hand", parentId: zone });
    const c4 = (await rows<{ id: string }>(sql`select flowless_id as id from migration.legacy_map where entity = 'customers' and legacy_id = 'C4' and organization_id = ${tenants.a.id}`))[0]!.id;
    const added = await as(owner).accounts.contacts.add({ customerId: c4, channel: "phone", value: "0711222333" });
    // Newest entity first: customers block the rollback first, then (once that is cleared) the hierarchy.
    await expect(as(owner).migration.batches.rollback({ batchId: first, reason: "Wrong cut-off" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringMatching(/C4 \(accounts, applications or contacts that were not part of this import still use this customer\)/) });
    expect(await count("accounts.customer")).toBe(4);
    await t.admin.execute(sql`delete from accounts.customer_contact where id = ${added.id}`);
    await expect(as(owner).migration.batches.rollback({ batchId: first, reason: "Wrong cut-off" })).rejects.toMatchObject({ message: expect.stringMatching(/H3 \(other records still use it/) });
    expect(await count("kernel.area")).toBe(5);
    await t.admin.execute(sql`delete from kernel.area where id = ${manual.id}`);
  });

  it("rolls back what the batch created: removes areas, routes, customers and contacts, retires tariff data", async () => {
    const result = await as(owner).migration.batches.rollback({ batchId: first, reason: "Wrong cut-off date" });
    expect(result.removed).toBe(26);
    expect(await count("kernel.area")).toBe(0);
    expect(await count("kernel.route")).toBe(0);
    expect(await count("accounts.customer")).toBe(0);
    expect(await count("accounts.customer_contact")).toBe(0);
    // Pricing history is append-only: it stays, retired.
    expect(await count("tariffs.tariff_version")).toBe(4);
    expect(await count("tariffs.category", sql`code in ('dom_metered','comm_metered','kiosk_vendor') and active`)).toBe(0);
    expect(await count("tariffs.tariff", sql`active`)).toBe(0);
    expect(await count("tariffs.charge_item", sql`code in ('reconn_penalty','sewer_levy','usage_legacy') and active`)).toBe(0);
    // The delete guard still holds outside a rollback.
    const c = await as(owner).accounts.customers.create({ type: "person", name: "Not an import" });
    await expect(withTenant(t.app, tenants.a.id, (x) => x.execute(sql`delete from accounts.customer where id = ${c.id}`))).rejects.toMatchObject({ cause: { message: expect.stringMatching(/never deleted, except by rolling back/) } });
  });

  it("imports again after a rollback: retired categories, tariffs and charge items are adopted, not duplicated", async () => {
    const { batchId, dry } = await prepare(sampleFiles(), "After rollback");
    expect(dry.totals).toMatchObject({ wouldCreate: 26, errors: 0 });
    const view = await commit(batchId);
    expect(view.status).toBe("committed");
    expect(await count("tariffs.tariff_version")).toBe(4);
    expect(await count("tariffs.category", sql`code in ('dom_metered','comm_metered','kiosk_vendor')`)).toBe(3);
    expect(await count("tariffs.category", sql`code in ('dom_metered','comm_metered','kiosk_vendor') and active`)).toBe(3);
    expect(await count("tariffs.tariff", sql`active`)).toBe(3);
    expect(await count("tariffs.charge_item_amount")).toBe(2);
    expect(await count("kernel.area")).toBe(4);
  });
});

describe("validation messages and cross references", () => {
  const csv = (header: string[], body: string[][]) => text([header, ...body].map((r) => r.join(",")).join("\r\n") + "\r\n");

  it("explains each problem with the column and the value", async () => {
    const { batchId, dry } = await prepare(
      {
        "hierarchy.csv": csv(["legacy_id", "kind", "code", "name", "parent_legacy_id", "area_legacy_id"], [
          ["X1", "village", "V1", "Village", "", ""],
          ["X2", "scheme", "S2", "Scheme two", "ZZ", ""],
          ["X3", "zone", "Z3", "Zone no parent", "", ""],
          ["X4", "zone", "Z4", "Zone unknown parent", "NOPE", ""],
          ["X5", "scheme", "S5", "Scheme five", "", ""],
          ["X5", "scheme", "S6", "Duplicate id", "", ""],
          ["X7", "scheme", "S7", "Scheme seven", "", "AREA"],
        ]),
        "categories.csv": csv(["legacy_id", "code", "name"], [["Y1", "Domestic!", "Bad code"], ["Y2", "", "No code"]]),
        "charge_items.csv": csv(["legacy_id", "code", "name", "type", "recurrence", "amount", "effective_from"], [
          ["I1", "fee_a", "Fee A", "fee", "", "10.505", "2024-01-01"],
          ["I2", "usage_a", "Usage", "usage", "", "10", "2024-01-01"],
          ["I3", "fee_b", "Fee B", "fee", "", "10", ""],
          ["I4", "fee_c", "Fee C", "fee", "monthly", "", ""],
          ["I5", "fee_d", "Fee D", "fee", "", "1e3", "2024-02-30"],
          ["I6", "fee_e", "Fee E", "tax", "", "", ""],
        ]),
        "tariffs.csv": csv(["legacy_id", "tariff_name", "type", "flat_basis", "effective_from", "bands", "rate", "flat_amounts", "note", "category_legacy_id"], [
          ["V1", "Bad token", "increasing_block", "", "2024-01-01", "0-6 at 50", "", "", "", ""],
          ["V2", "Gap", "increasing_block", "", "2024-01-01", "0-6=50.00; 8-=60.00", "", "", "", ""],
          ["V3", "Falling", "increasing_block", "", "2024-01-01", "0-6=50.00; 6-=40.00", "", "", "", ""],
          ["V4", "No rate", "uniform", "", "2024-01-01", "", "", "", "", ""],
          ["V5", "Bad cat", "uniform", "", "2024-01-01", "", "10", "", "", "ZZZ"],
          ["V6", "Basis", "flat_rate", "taps", "2024-01-01", "", "", "1500", "", ""],
          ["V7", "Not closed", "increasing_block", "", "2024-01-01", "0-6=50.00", "", "", "", ""],
        ]),
        "customers.csv": csv(["legacy_id", "customer_type", "name", "national_id", "registration_number", "language", "notes"], [
          ["U1", "company", "Bad type", "", "", "", ""],
          ["U2", "organization", "Org with id", "123", "", "", ""],
          ["U3", "person", "Person with reg", "", "R1", "", ""],
          ["U4", "person", "Bad language", "", "", "Swahili!", ""],
          ["U5", "person", "", "", "", "", ""],
        ]),
        "contacts.csv": csv(["legacy_id", "customer_legacy_id", "channel", "value", "kind", "is_primary"], [
          ["W1", "NOPE", "phone", "0712345678", "", ""],
          ["W2", "U3", "phone", "12", "", ""],
          ["W3", "U3", "phone", "254000000000", "", "yes"],
          ["W4", "U3", "email", "not-an-email", "", ""],
          ["W5", "U3", "phone", "0712345678", "mobile", ""],
          ["W6", "U3", "phone", "0712345678", "", "maybe"],
        ]),
      },
      "Bad rows",
    );
    expect(dry.totals.errors).toBeGreaterThan(20);
    const all = await messages(batchId);
    const has = (re: RegExp) => expect(all.some((m) => re.test(m)), `${re} in:\n${all.join("\n")}`).toBe(true);
    has(/^kind\|kind "village" is not valid; use one of: scheme, zone, sub_zone, dma, route/);
    has(/^parent_legacy_id\|A scheme has no parent/);
    has(/^parent_legacy_id\|A zone needs a parent/);
    has(/^parent_legacy_id\|Parent "NOPE" is not in this file and was not imported before/);
    has(/^area_legacy_id\|Only a route has an area/);
    has(/^legacy_id\|Legacy ID X5 is already on row 6 of this file/);
    has(/^code\|code "Domestic!" must be lower-case letters/);
    has(/^code\|Code is required/);
    has(/^amount\|amount "10.505" is not an amount with at most 2 decimals/);
    has(/^amount\|A usage item is priced by a tariff/);
    has(/^effective_from\|effective_from is required with an amount/);
    has(/^recurrence\|Only a recurring item has a recurrence/);
    has(/^amount\|amount "1e3" is not an amount/);
    has(/^effective_from\|effective_from "2024-02-30" is not a date/);
    has(/^type\|type "tax" is not valid/);
    has(/^bands\|band "0-6 at 50" is not like 0-6=82.50/);
    has(/^bands\|Gap between bands 1 and 2/);
    has(/^bands\|Rates must not fall from band 1 to band 2/);
    has(/^rate\|rate is required/);
    has(/^category_legacy_id\|Category "ZZZ" is not in this file and was not imported before/);
    has(/^flat_amounts\|Every amount needs a taps to apply to/);
    has(/^customer_type\|customer_type "company" is not valid; use one of: person, organization/);
    has(/^national_id\|An organization has a registration number, not a national id/);
    has(/^registration_number\|A person has a national id, not a registration number/);
    has(/^language\|language "Swahili!" is not a code/);
    has(/^name\|Name is required/);
    has(/^customer_legacy_id\|Customer "NOPE" is not in this file and was not imported before/);
    has(/^value\|Not a valid phone number/);
    has(/^is_primary\|A placeholder number cannot be the primary phone/);
    has(/^value\|That is not a valid email address/);
    has(/^kind\|kind "mobile" is not valid/);
    has(/^is_primary\|is_primary "maybe" is not yes or no/);
  });

  it("fails a row at commit with a message when its target refuses it, and carries on with the rest", async () => {
    await as(owner).tariffs.categories.create({ code: "taken_code", name: "Made by hand" });
    const { batchId } = await prepare({ "categories.csv": csv(["legacy_id", "code", "name"], [["Z1", "taken_code", "Clash"], ["Z2", "fresh_code", "Fresh"]]) }, "Clash");
    await as(owner).migration.batches.commit({ batchId, allowErrors: false });
    await runJobs(t.app, jobs);
    const view = await as(owner).migration.batches.get({ batchId });
    expect(view.status).toBe("failed");
    expect(view.counts.find((c) => c.entity === "categories")).toMatchObject({ committed: 1, failed: 1 });
    expect(await messages(batchId)).toContain('|A category with code "taken_code" already exists and was not made by an import');
  });

  it("finds a parent that comes later in the same file, and names a missing one when its parent failed", async () => {
    const { batchId } = await prepare(
      {
        "hierarchy.csv": csv(["legacy_id", "kind", "code", "name", "parent_legacy_id", "area_legacy_id"], [
          ["L2", "zone", "LZ", "Late zone", "L1", ""],
          ["L1", "scheme", "LS", "Late scheme", "", ""],
          ["L3", "scheme", "KWS", "Same code as an earlier scheme", "", ""],
          ["L4", "zone", "LZ4", "Child of the failed one", "L3", ""],
        ]),
      },
      "Order",
    );
    await as(owner).migration.batches.commit({ batchId, allowErrors: false });
    await runJobs(t.app, jobs);
    const view = await as(owner).migration.batches.get({ batchId });
    expect(view.counts.find((c) => c.entity === "hierarchy")).toMatchObject({ committed: 2, failed: 2 });
    const all = await messages(batchId);
    expect(all.some((m) => /A scheme with code|already used|code is already used/i.test(m) || /KWS/.test(m) || /That area code is already used/.test(m))).toBe(true);
    expect(all.some((m) => /"L3" has not been created/.test(m))).toBe(true);
  });

  it("does not stage an unlicensed module's entity", async () => {
    const batchId = await newBatch(ownerB, "No tariffs");
    await upload(ownerB, batchId, "customers.csv", sample("customers"));
    await upload(ownerB, batchId, "tariffs.csv", sample("tariffs"));
    await stageBatch(B(), memory.storage, batchId);
    const view = await as(ownerB).migration.batches.get({ batchId });
    expect(view.counts.map((c) => c.entity)).toEqual(["customers"]);
    expect(JSON.stringify(view)).toMatch(/tariffs/i);
  });
});
