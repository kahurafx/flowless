import { startTestDatabase, tenants, type TestDatabase } from "@flowless/db/testing";
import { activationConfigSchema, addDays, startOfDayIn, todayIn } from "@flowless/shared-types";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drainOutbox } from "../../../kernel/events";
import { setEntitlements } from "../../../kernel/entitlement-store";
import { createMemoryStorage } from "../../../kernel/storage";
import { createCaller } from "../../../root";
import { addMember, callerFor, sessionOf, type Member } from "../../../test-support";
import { activationSetting } from "../../accounts";
import { consumers } from "../../../wiring";
import { newSessionToken } from "../secrets";

/*
 * Phase 9 P4: customers send their meter readings (M-03, M-11), compared with the meter reader's allowing for the days between
 * (derived, nothing editable stored); a bill dispute with a dial photo; photos through the file service; scoping.
 */

let t: TestDatabase;
let owner: Member;
const A = tenants.a.id;
const ALL = ["accounts", "tariffs", "billing", "metering", "communications", "portal"] as const;
const staff = () => callerFor(t, owner);
const mem = createMemoryStorage();
const asCustomer = (token: string) => createCaller({ db: t.app, session: null, customerToken: token, clientIp: null, storage: mem.storage });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code ?? "ERROR");
const ago = (days: number, from = new Date()) => new Date(from.getTime() - days * 86_400_000);
const ZONE = "Africa/Nairobi";
const monthBefore = (month: string) => addDays(`${month}-01`, -1).slice(0, 7);
const LAST_MONTH = monthBefore(todayIn(ZONE).slice(0, 7));
/** Noon, organization time, on a day of last month: recent enough for a customer to send, whatever today is. */
const lastMonth = (day: number) => new Date(startOfDayIn(`${LAST_MONTH}-${day}`, ZONE).getTime() + 12 * 3_600_000);
/**
 * When the customer reads the dial in the comparison tests. The reader's reading 10 days earlier is then in the same cycle (the
 * calendar month), which "10 days before now" is not in the first days of a month.
 */
const READ_AT = lastMonth(20);
const BANDS = [{ from: 0, to: null, rate: 8250n }];
let zone: string;
let categoryId: string;
let invoiceTypeId: string;
let phoneN = 0;

interface Home {
  customerId: string;
  accountId: string;
  number: string;
  meterId: string;
  servicePointId: string;
  token: string;
  identity: string;
}

/** A customer with an account, a meter installed 100 days before `asAt` (default now) at 100 and office readings 130 (70 days before) and 160 (40 days before): one unit a day. */
async function home(name: string, options: { history?: boolean; asAt?: Date } = {}): Promise<Home> {
  const typed = `0750${String(200_000 + ++phoneN)}`;
  const c = await staff().accounts.customers.create({ type: "person", name, contacts: [{ channel: "phone", value: typed, isPrimary: true }] });
  const a = await staff().accounts.create({ customerId: c.id });
  await staff().accounts.activate({ accountId: a.id, reason: "Test" });
  const sp = await staff().accounts.servicePoints.create({ accountId: a.id, address: "Plot 1", location: { lat: -1.2, lng: 36.9 }, zoneId: zone, connectionStatus: "CONNECTED" });
  await t.admin.execute(sql`update accounts.account_holder set valid_from = '2025-01-01' where account_id = ${a.id}`);
  const meter = (await staff().metering.meters.register({ serial: `PM-${randomUUID().slice(0, 8)}`, dialDigits: 6 })).meter;
  await staff().metering.installations.install({ meterId: meter.id, servicePointId: sp.id, installedAt: ago(100, options.asAt), initialReading: { value: 100 } });
  if (options.history !== false) {
    for (const [d, v] of [[70, 130], [40, 160]] as const) await staff().metering.readings.record({ id: randomUUID(), meterId: meter.id, value: v, readAt: ago(d, options.asAt), source: "office" });
  }
  const identity = randomUUID();
  const { token, hash } = newSessionToken(A);
  await t.admin.execute(sql`insert into portal.customer_identity (id, organization_id, phone, verified_at) values (${identity}, ${A}, ${`254${typed.slice(1)}`}, now())`);
  await t.admin.execute(sql`insert into portal.identity_customer (organization_id, identity_id, customer_id, via, claim_code_id) values (${A}, ${identity}, ${c.id}, 'claim_code', ${randomUUID()})`);
  await t.admin.execute(sql`insert into portal.portal_session (organization_id, identity_id, token_hash, expires_at) values (${A}, ${identity}, ${hash}, now() + interval '1 day')`);
  return { customerId: c.id, accountId: a.id, number: a.number, meterId: meter.id, servicePointId: sp.id, token, identity };
}

/** The meter reader's reading, 10 days before `asAt` (default now), 190 (one unit a day since 160 forty days before would be 190: on trend). */
const technician = (h: Home, value = 190, daysAgo = 10, asAt?: Date) => staff().metering.readings.record({ id: randomUUID(), meterId: h.meterId, value, readAt: ago(daysAgo, asAt), source: "technician" });

let photoN = 0;
async function photo(h: Home): Promise<string> {
  const id = randomUUID();
  const c = asCustomer(h.token);
  const sizeBytes = 1000 + ++photoN;
  const { file } = await c.portal.uploads.announce({ id, fileName: "dial.jpg", mimeType: "image/jpeg", sizeBytes });
  const [row] = await t.admin.execute<{ storage_key: string }>(sql`select storage_key from kernel.file where id = ${file.id}`);
  mem.put(row!.storage_key, sizeBytes);
  await c.portal.uploads.confirm({ id });
  return id;
}

const cases = (readingId: string) => t.admin.execute<{ reference: string; reason: string; origin: string; priority: string; bill_id: string | null; id: string }>(sql`select id, reference, reason, origin, priority, bill_id from metering.reading_disagreement where customer_reading_id = ${readingId}`);
const messages = async (prefix: string) => {
  await drainOutbox(t.app, consumers);
  return t.admin.execute<{ subject_ref: string }>(sql`select subject_ref from communications.message where subject_ref like ${`${prefix}%`}`);
};

beforeAll(async () => {
  t = await startTestDatabase();
  owner = await addMember(t, A, "owner");
  await setEntitlements(t.app, A, [...ALL]);
  const c = staff();
  const scheme = await c.hierarchy.createArea({ level: "scheme", code: "S1", name: "Scheme" });
  zone = (await c.hierarchy.createArea({ level: "zone", code: "Z1", name: "Zone 1", parentId: scheme.id })).id;
  const current = (await c.config.list()).find((s: { key: string }) => s.key === activationSetting.key)!;
  await c.config.set({
    key: activationSetting.key,
    value: activationConfigSchema.parse({ gates: { payment_threshold: { enabled: false }, meter_installed: { enabled: false }, initial_reading: { enabled: false } } }),
    expectedVersion: current.version,
  });
  const tariff = await c.tariffs.create({ name: "Domestic", type: "increasing_block", content: { type: "increasing_block", bands: BANDS } });
  await c.tariffs.addVersion({ tariffId: tariff.id, content: { type: "increasing_block", bands: BANDS }, effectiveFrom: "2020-01-01" });
  const standing = await c.tariffs.chargeItems.create({ code: "standing", name: "Standing charge", type: "recurring", amount: 15_000n });
  await c.tariffs.chargeItems.addAmountVersion({ chargeItemId: standing.id, amount: 15_000n, effectiveFrom: "2020-01-01" });
  const category = await c.tariffs.categories.create({ code: "domestic", name: "Domestic" });
  await c.tariffs.categories.assignTariff({ categoryId: category.id, tariffId: tariff.id, standingChargeItemId: standing.id, effectiveFrom: "2020-01-01" });
  categoryId = category.id;
  invoiceTypeId = (await c.tariffs.invoiceTypes.create({ code: "water_bill", name: "Water bill", appliesTo: "account", numbering: { prefix: "INV-", width: 6, start: 1 } })).id;
  await c.communications.templates.seedDefaults();
});
afterAll(() => t?.stop());

describe("sending a reading", () => {
  it("shows the meters held and the last reading that stands for billing, read-only", async () => {
    const h = await home("Meters Mary");
    const meters = await asCustomer(h.token).portal.readings.meters();
    expect(meters).toMatchObject([{ accountNumber: h.number, meterId: h.meterId, dialDigits: expect.any(Number), photoRequired: true, lastReading: { value: 160, by: "utility", units: 30 } }]);
    // Another customer's account and meter are not found.
    const other = await home("Other Olive");
    expect(await code(asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: other.accountId, value: 170 }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, meterId: other.meterId, value: 170 }))).toBe("NOT_FOUND");
  });

  it("with no meter reader's reading yet, follows the existing policy: stored as the cycle's reading, in plain words, and replays by id", async () => {
    const h = await home("First Faith");
    const id = randomUUID();
    const first = await asCustomer(h.token).portal.readings.submit({ id, accountId: h.accountId, value: 175 });
    expect(first).toMatchObject({ readingId: id, replayed: false, status: "accepted", reference: null });
    const again = await asCustomer(h.token).portal.readings.submit({ id, accountId: h.accountId, value: 175 });
    expect(again).toMatchObject({ readingId: id, replayed: true });
    expect(await code(asCustomer(h.token).portal.readings.submit({ id, accountId: h.accountId, value: 176 }))).toBe("CONFLICT");
    const [counted] = await t.admin.execute<{ n: string }>(sql`select count(*) n from metering.reading where id = ${id}`);
    const n = counted!.n;
    expect(Number(n)).toBe(1);
    const list = await asCustomer(h.token).portal.readings.list({});
    expect(list).toMatchObject([{ id, value: 175, outcome: { status: "accepted" } }]);
  });

  it("does not raise a disagreement for a reading that agrees, including a higher one the days between explain", async () => {
    const h = await home("Agree Ann", { asAt: READ_AT });
    await technician(h, 190, 10, READ_AT);
    const close = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 191, readAt: READ_AT });
    expect(close).toMatchObject({ status: "received", reference: null });
    // 10 days at about a unit a day: 200 is plausible.
    const later = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 199, readAt: new Date(READ_AT.getTime() + 60_000) });
    expect(later).toMatchObject({ status: "received", reference: null });
    expect(await cases(close.readingId)).toHaveLength(0);
    const rows = await t.admin.execute<{ cleared: boolean; flags: string[]; type: string | null }>(sql`
      select s.cleared, r.flags, (select e.type from kernel.exception e where e.dedupe_key = 'reading:' || r.id::text) as type
        from metering.reading r join lateral (select cleared from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true
       where r.id in (${close.readingId}, ${later.readingId})`);
    expect(rows.every((r) => !r.cleared && r.flags.includes("AGREES_WITH_STAFF") && r.type === null)).toBe(true);
    // The meter reader's reading is still the only one that stands.
    expect((await asCustomer(h.token).portal.readings.meters())[0]!.lastReading).toMatchObject({ value: 190, by: "meter_reader" });
  });

  it("raises a case when the customer reads lower than the meter reader (even with no validation flag), tells them once, and never says discarded", async () => {
    const h = await home("Lower Lucy", { asAt: READ_AT });
    await technician(h, 197, 10, READ_AT);
    const sent = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 191, readAt: READ_AT });
    expect(sent).toMatchObject({ status: "under_review", replayed: false });
    expect(sent.reference).toMatch(/^RD-[A-Z0-9]{6}$/);
    const [c] = await cases(sent.readingId);
    expect(c).toMatchObject({ reason: "lower", origin: "detected", priority: "normal" });
    const [ex] = await t.admin.execute<{ type: string; owner_user_id: string | null }>(sql`select type, owner_user_id from kernel.exception where dedupe_key = ${`reading:${sent.readingId}`} and status <> 'resolved'`);
    expect(ex).toMatchObject({ type: "READING_DISAGREEMENT" });
    await asCustomer(h.token).portal.readings.submit({ id: sent.readingId, accountId: h.accountId, value: 191 });
    expect(await messages(`portal.reading_received:${c!.id}`)).toHaveLength(1);
    const list = await asCustomer(h.token).portal.readings.list({});
    expect(list[0]!.outcome).toMatchObject({ status: "under_review", reference: sent.reference });
    expect(JSON.stringify(list)).not.toMatch(/discard|void|superseded|technician/i);
  });

  it("raises a case when the customer is higher than the days between can explain", async () => {
    const h = await home("Excess Eve", { asAt: READ_AT });
    await technician(h, 190, 10, READ_AT);
    const sent = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 400, readAt: READ_AT });
    expect(sent.status).toBe("under_review");
    expect((await cases(sent.readingId))[0]).toMatchObject({ reason: "excess" });
  });

  it("with no history to learn from, judges only readings taken close together", async () => {
    const h = await home("Bare Bella", { history: false, asAt: READ_AT });
    await technician(h, 130, 0.01, READ_AT);
    const same = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 160, readAt: READ_AT });
    expect(same.status).toBe("under_review");
    expect((await cases(same.readingId))[0]).toMatchObject({ reason: "excess" });
  });

  it("limits readings a day and refuses a future or a stale reading time and a photo that is not theirs", async () => {
    const h = await home("Limit Lena");
    const c = asCustomer(h.token);
    expect(await code(c.portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 170, readAt: new Date(Date.now() + 3_600_000) }))).toBe("BAD_REQUEST");
    expect(await code(c.portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 170, readAt: ago(90) }))).toBe("BAD_REQUEST");
    const other = await home("Photo Pat");
    const theirs = await photo(other);
    expect(await code(c.portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 170, photoFileId: theirs }))).toBe("BAD_REQUEST");
    expect(await code(c.portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 170, photoFileId: randomUUID() }))).toBe("BAD_REQUEST");
    const history = await staff().config.history({ key: "portal.readingDispute" });
    await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 14, photoRequired: true, perDayLimit: 2 }, expectedVersion: history.length });
    const ok = (v: number) => c.portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: v });
    await ok(171);
    await ok(172);
    expect(await code(ok(173))).toBe("TOO_MANY_REQUESTS");
    const after = await staff().config.history({ key: "portal.readingDispute" });
    await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 14, photoRequired: true, perDayLimit: 10 }, expectedVersion: after.length });
  });
});

describe("a customer's reading and the photo rule (M-04, NF-24)", () => {
  const photoItem = (readingId: string) => t.admin.execute<{ owner_user_id: string | null; status: string }>(sql`select owner_user_id, status from kernel.exception where dedupe_key = ${`reading-photo:${readingId}`}`);

  it("is accepted without a photo and owned by an approver whose scope covers the place, a supervisor first", async () => {
    const away = await addMember(t, A, "supervisor");
    const h = await home("Photoless Phil");
    const elsewhere = (await staff().hierarchy.createRoute({ code: `PX-${phoneN}`, name: "Elsewhere" })).id;
    await staff().access.setScope({ userId: away.userId, areaIds: [], routeIds: [elsewhere] });
    const near = await addMember(t, A, "supervisor");
    await staff().access.setScope({ userId: near.userId, areaIds: [zone], routeIds: [] });
    const sent = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 175 });
    expect(sent.status).toBe("accepted");
    expect(await photoItem(sent.readingId)).toEqual([{ owner_user_id: near.userId, status: "open" }]);
    await asCustomer(h.token).portal.readings.submit({ id: sent.readingId, accountId: h.accountId, value: 175 });
    expect(await photoItem(sent.readingId)).toHaveLength(1);
  });

  it("raises nothing with a photo, which staff can open from the reading", async () => {
    const h = await home("Pictured Pia");
    const photoFileId = await photo(h);
    const sent = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 175, photoFileId });
    expect(await photoItem(sent.readingId)).toEqual([]);
    const seen = await createCaller({ db: t.app, session: sessionOf(owner), storage: mem.storage }).metering.readings.photo({ readingId: sent.readingId });
    expect(seen).toMatchObject({ status: "uploaded", fileId: photoFileId, url: expect.stringContaining("memory://") });
  });

  it("queues a bill dispute sent without a photo, also when the system closes the case at once, and follows the setting", async () => {
    const h = await home("Dispute Pat");
    const found = (await staff().config.list()).find((s: { key: string }) => s.key === "metering.photos")!;
    await staff().config.set({ key: "metering.photos", value: { required: false }, expectedVersion: found.latestVersion });
    try {
      expect((await asCustomer(h.token).portal.readings.meters())[0]!.photoRequired).toBe(false);
    } finally {
      await staff().config.set({ key: "metering.photos", value: { required: true }, expectedVersion: found.latestVersion + 1 });
    }
    await technician(h, 190, 20);
    await staff().billing.invoices.issueUsage({ idempotencyKey: `photo-${randomUUID()}`, accountId: h.accountId, categoryId, invoiceTypeId, period: "2025-03", reading: { dial: 125 }, readings: [{ period: "2025-02", kind: "actual", dial: 110 }] });
    const [bill] = await asCustomer(h.token).portal.bills.list({});
    const rule = (await staff().config.list()).find((s: { key: string }) => s.key === "portal.readingDispute")!;
    await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 14, photoRequired: false, perDayLimit: 10 }, expectedVersion: rule.latestVersion });
    try {
      const sent = await asCustomer(h.token).portal.bills.disputeReading({ id: randomUUID(), billId: bill!.id, value: 191 });
      expect(sent.status).toBe("reviewed");
      expect(await photoItem(sent.readingId)).toMatchObject([{ status: "open" }]);
    } finally {
      await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 14, photoRequired: true, perDayLimit: 10 }, expectedVersion: rule.latestVersion + 1 });
    }
  });
});

describe("my reading is different (bill dispute)", () => {
  async function billed(h: Home) {
    await staff().billing.invoices.issueUsage({ idempotencyKey: `dispute-${randomUUID()}`, accountId: h.accountId, categoryId, invoiceTypeId, period: "2025-03", reading: { dial: 125 }, readings: [{ period: "2025-02", kind: "actual", dial: 110 }] });
    const [bill] = await asCustomer(h.token).portal.bills.list({});
    return bill!;
  }

  it("needs a dial photo, is high priority inside the window and tied to the bill, and acknowledges with the reference once", async () => {
    const h = await home("Dispute Dan");
    // The meter reader's reading belongs to the billed service period (starting 2025-03-01 in this test's billing).
    await technician(h, 197, 20);
    const bill = await billed(h);
    const c = asCustomer(h.token);
    expect(await code(c.portal.bills.disputeReading({ id: randomUUID(), billId: bill.id, value: 191 }))).toBe("BAD_REQUEST");
    const p = await photo(h);
    const sent = await c.portal.bills.disputeReading({ id: randomUUID(), billId: bill.id, value: 191, photoFileId: p });
    expect(sent).toMatchObject({ status: "under_review", priority: "high", outsideWindow: false });
    const [row] = await cases(sent.readingId);
    expect(row).toMatchObject({ origin: "bill_dispute", priority: "high", bill_id: bill.id, reason: "lower" });
    expect((await messages(`portal.reading_received:${row!.id}`)).length).toBe(1);
    // Another customer cannot dispute this bill.
    const other = await home("Nosy Ned");
    expect(await code(asCustomer(other.token).portal.bills.disputeReading({ id: randomUUID(), billId: bill.id, value: 1, photoFileId: await photo(other) }))).toBe("NOT_FOUND");
  });

  it("a dispute that agrees opens a case and the system closes it at once with a plain reason", async () => {
    const h = await home("Dispute Agnes");
    await technician(h, 190, 20);
    const bill = await billed(h);
    const sent = await asCustomer(h.token).portal.bills.disputeReading({ id: randomUUID(), billId: bill.id, value: 191, photoFileId: await photo(h) });
    expect(sent.status).toBe("reviewed");
    expect(sent.reference).toMatch(/^RD-/);
    const steps = await t.admin.execute<{ kind: string; actor_user_id: string | null }>(sql`select kind, actor_user_id from metering.disagreement_step where disagreement_id = (select id from metering.reading_disagreement where customer_reading_id = ${sent.readingId})`);
    expect(steps).toEqual([{ kind: "confirmed_staff", actor_user_id: null }]);
    const [open] = await t.admin.execute<{ n: string }>(sql`select count(*) n from kernel.exception where dedupe_key = ${`reading:${sent.readingId}`} and status <> 'resolved'`);
    expect(Number(open!.n)).toBe(0);
  });

  it("outside the window, or with the photo optional and left out, is stored and compared at normal priority", async () => {
    const h = await home("Late Lydia");
    await technician(h, 197, 20);
    const bill = await billed(h);
    const history = await staff().config.history({ key: "portal.readingDispute" });
    await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 0, photoRequired: false, perDayLimit: 10 }, expectedVersion: history.length });
    // Issued today, window of 0 days: still inside on the day. Backdate the issue date to be outside.
    await t.admin.execute(sql`update billing.document set issued_on = issued_on - 30 where id = ${bill.id}`);
    const noPhoto = await asCustomer(h.token).portal.bills.disputeReading({ id: randomUUID(), billId: bill.id, value: 191 });
    expect(noPhoto).toMatchObject({ priority: "normal", outsideWindow: true, status: "under_review" });
    expect((await cases(noPhoto.readingId))[0]).toMatchObject({ priority: "normal", origin: "bill_dispute" });
    const after = await staff().config.history({ key: "portal.readingDispute" });
    await staff().config.set({ key: "portal.readingDispute", value: { windowDays: 14, photoRequired: true, perDayLimit: 10 }, expectedVersion: after.length });
  });
});

describe("the dispute window counts organization dates (NF-33)", () => {
  it("measures a bill's age from the organization's today", async () => {
    // Whichever of UTC+14 and UTC-12 is on another date than UTC at this hour.
    const zone = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Etc/GMT+12";
    const set = async (key: string, value: object) => {
      const found = (await staff().config.list()).find((s: { key: string }) => s.key === key)!;
      await staff().config.set({ key, value, expectedVersion: found.latestVersion });
    };
    const h = await home("Zone Zena");
    await technician(h, 197, 20);
    await staff().billing.invoices.issueUsage({ idempotencyKey: `window-${randomUUID()}`, accountId: h.accountId, categoryId, invoiceTypeId, period: "2025-03", reading: { dial: 125 }, readings: [{ period: "2025-02", kind: "actual", dial: 110 }] });
    const [bill] = await asCustomer(h.token).portal.bills.list({});
    await set("kernel.regional", { timeZone: zone, locale: "en-KE" });
    try {
      const today = todayIn(zone);
      // Ahead of UTC the bill is 15 days old there (14 by UTC): outside. Behind it is 14 days old (15 by UTC): inside.
      const ahead = today > new Date().toISOString().slice(0, 10);
      await t.admin.execute(sql`update billing.document set issued_on = ${addDays(today, ahead ? -15 : -14)}::date where id = ${bill!.id}`);
      await set("portal.readingDispute", { windowDays: 14, photoRequired: false, perDayLimit: 10 });
      const sent = await asCustomer(h.token).portal.bills.disputeReading({ id: randomUUID(), billId: bill!.id, value: 191 });
      expect(sent.outsideWindow).toBe(ahead);
    } finally {
      await set("kernel.regional", { timeZone: ZONE, locale: "en-KE" });
      await set("portal.readingDispute", { windowDays: 14, photoRequired: true, perDayLimit: 10 });
    }
  });
});

describe("customer photos", () => {
  it("accepts photos only, keeps them to their owner, and announces idempotently", async () => {
    const h = await home("Photo Pia");
    const c = asCustomer(h.token);
    const id = randomUUID();
    expect(await code(c.portal.uploads.announce({ id, fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 100 }))).toBe("BAD_REQUEST");
    const one = await c.portal.uploads.announce({ id, fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 500 });
    const two = await c.portal.uploads.announce({ id, fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 500 });
    expect(two.file.id).toBe(one.file.id);
    expect(await code(c.portal.uploads.confirm({ id }))).toBe("PRECONDITION_FAILED");
    const other = await home("Photo Paul");
    expect(await code(asCustomer(other.token).portal.uploads.confirm({ id }))).toBe("NOT_FOUND");
    expect(await code(asCustomer(other.token).portal.uploads.announce({ id, fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 500 }))).toBe("CONFLICT");
  });
});

// Last in the file: a bill closes its month and every month before it for the whole organization.
describe("a reading inside a closed period", () => {
  it("accepts a late reading inside a closed period but never lets it stand by itself (M-11)", async () => {
    const h = await home("Closed Cora", { history: false });
    // A bill for a period closes the months up to it.
    await staff().billing.invoices.issueUsage({ idempotencyKey: `closed-${randomUUID()}`, accountId: h.accountId, categoryId, invoiceTypeId, period: LAST_MONTH, reading: { dial: 170 }, readings: [{ period: monthBefore(LAST_MONTH), kind: "actual", dial: 160 }] });
    const sent = await asCustomer(h.token).portal.readings.submit({ id: randomUUID(), accountId: h.accountId, value: 166, readAt: lastMonth(15) });
    expect(sent.status).toBe("under_review");
    const [r] = await t.admin.execute<{ cleared: boolean; flags: string[] }>(sql`select s.cleared, r.flags from metering.reading r join lateral (select cleared from metering.reading_status where reading_id = r.id order by seq desc limit 1) s on true where r.id = ${sent.readingId}`);
    expect(r!.cleared).toBe(false);
    expect(r!.flags).toContain("CLOSED_PERIOD");
  });
});
