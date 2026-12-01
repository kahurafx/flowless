// Dev data for the customer portal (Phase 9), for MAJISAFI. Written through the real API: staff things as the owner, and the
// customer's own things (readings, complaints) as the customer, signed in the way a customer signs in, by a one-time code
// that is read from Communications' message list (the fake provider sends nothing anywhere). Contents:
//  - two claim codes, for customers with no usable phone (printed once when issued; only their hash is kept);
//  - a complaint "in progress" (assigned, with a reply and an internal note) and a complaint resolved with a reply;
//  - two disagreements between a customer's meter reading and the meter reader's, on the demonstration meters
//    `MS-SEED-001` and `MS-SEED-002` (Communications' seed installs them): one left OPEN (a READING_DISAGREEMENT exception) and
//    one RESOLVED by confirming the reader's reading.
// Everything has a fixed id or is looked up first, so a second run changes nothing. Needs Communications (sign-in by code),
// Metering and Accounts; each part is skipped with a log line when what it needs is missing.
import { createCaller, jobs, runJobs } from "@flowless/api";
import type { Database } from "@flowless/db";
import { startOfDayIn, todayIn } from "@flowless/shared-types";

type Api = ReturnType<typeof createCaller>;

export interface PortalSeedContext {
  api: Api;
  organizationCode: string;
  db: Database;
  drain: () => Promise<unknown>;
  /** A staff member to take the open complaint (the supervisor). */
  supervisorId: string | null;
}

export interface PortalSeedOutcome {
  claimCodes: number;
  complaints: number;
  disagreementsOpen: number;
  disagreementsResolved: number;
  skipped: string | null;
}

const ID = (n: number) => `5eed0900-0000-4000-8000-${String(n).padStart(12, "0")}`;
// The second demonstration meter first: its account is a plain domestic one that Collections (Phase 10) can bill, and the first
// customer's reading disagreement stays OPEN, so Collections keeps that account off the disconnection list for that reason.
const METERS = ["5eed0c00-0000-4000-8000-000000000002", "5eed0c00-0000-4000-8000-000000000001"] as const;
const READINGS = [
  { staff: ID(1), customer: ID(2), staffValue: 36, customerValue: 95 }, // far above what the days between explain: stays open
  { staff: ID(3), customer: ID(4), staffValue: 38, customerValue: 30 }, // below the reader's: resolved
] as const;
const COMPLAINTS = { open: ID(10), resolved: ID(11) } as const;
const day = 86_400_000;

/**
 * When the reader read the demonstration meters: two days ago, but never before this month began. A customer's reading is compared
 * only with a reader's reading of the same cycle (the calendar month, organization time zone), and the customers send theirs now.
 */
function readersVisit(now: number, zone: string): Date {
  const monthStart = startOfDayIn(`${todayIn(zone, new Date(now)).slice(0, 7)}-01`, zone).getTime();
  return new Date(now - 2 * day >= monthStart ? now - 2 * day : (monthStart + now) / 2);
}

async function settle(cx: PortalSeedContext) {
  for (let i = 0; i < 20; i += 1) {
    await cx.drain();
    if ((await runJobs(cx.db, jobs, { batch: 20 })).claimed === 0) break;
  }
  await cx.drain();
}

const missing = (p: Promise<unknown>) => p.then(() => false, () => true);

/** Signs a customer in with a code sent to their phone, reading the code from the message list. Returns a session token. */
async function signIn(cx: PortalSeedContext, phone: string): Promise<string | null> {
  const open = createCaller({ db: cx.db, session: null, customerToken: null, clientIp: null });
  const started = await open.portal.public.otpRequest({ orgCode: cx.organizationCode, phone });
  await settle(cx);
  const [message] = (await cx.api.communications.messages.list({ limit: 50 })).filter((m) => m.templateKey === "portal.otp" && m.recipient === phone).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (!message) return null;
  const body = (await cx.api.communications.messages.get({ messageId: message.id })).message.body ?? "";
  const code = /\b(\d{4,8})\b/.exec(body)?.[1];
  if (!code) return null;
  const verified = await open.portal.public.otpVerify({ orgCode: cx.organizationCode, challengeId: started.challengeId, code });
  return verified.ok ? verified.token : null;
}

export async function seedPortalData(cx: PortalSeedContext): Promise<PortalSeedOutcome> {
  const { api } = cx;
  const outcome: PortalSeedOutcome = { claimCodes: 0, complaints: 0, disagreementsOpen: 0, disagreementsResolved: 0, skipped: null };
  const licensed = await api.entitlements.list();
  if (!licensed.includes("portal") || !licensed.includes("accounts")) return { ...outcome, skipped: "Portal or Accounts is not licensed" };

  /* ---------- claim codes for customers who cannot get a code by SMS ---------- */
  const customers = await api.accounts.customers.list({ limit: 200 });
  // Customers with no usable phone, in a stable order; the first two get a code, and any who ever had one count as done (a re-run
  // issues nothing, even when the code has since expired or been used: issue another from the staff screen).
  const noPhone: { id: string; name: string }[] = [];
  for (const c of [...customers].sort((a, b) => a.id.localeCompare(b.id))) {
    const detail = await api.accounts.customers.get({ id: c.id });
    if (!detail.contacts.some((x) => x.channel === "phone" && !x.isPlaceholder && x.normalized)) noPhone.push({ id: c.id, name: c.name });
  }
  let have = 0;
  for (const c of noPhone) if ((await api.portal.claims.list({ customerId: c.id })).length > 0) have += 1;
  for (const c of noPhone) {
    if (have >= 2) break;
    if ((await api.portal.claims.list({ customerId: c.id })).length > 0) continue;
    const made = await api.portal.claims.issue({ customerId: c.id, reason: "no_phone" });
    have += 1;
    console.log("Portal seed: claim code for %s: %s (shown once; valid 72 hours)", c.name, made.code);
  }
  outcome.claimCodes = have;

  /* ---------- the customers who read meters and complain ---------- */
  if (!licensed.includes("communications") || !licensed.includes("metering")) return { ...outcome, skipped: "Communications or Metering is not licensed: no customer readings or complaints" };
  const installed = await api.metering.installations.list({ limit: 200 });
  const homes: { accountId: string; meterId: string; phone: string; customerName: string }[] = [];
  for (const meterId of METERS) {
    const inst = installed.find((i) => i.meterId === meterId && !i.removedAt);
    if (!inst) continue;
    for (const a of await api.accounts.list({ limit: 200 })) {
      if (!(await api.accounts.servicePoints.list({ accountId: a.id })).some((sp) => sp.id === inst.servicePointId)) continue;
      const detail = await api.accounts.customers.get({ id: a.customerId });
      const phone = detail.contacts.find((x) => x.channel === "phone" && !x.isPlaceholder && x.normalized)?.normalized;
      // The two demo customers must sign in with DIFFERENT phones (a shared number would make the sign-in ambiguous), and one
      // customer can hold both accounts: take the first account on this meter whose phone no earlier demo customer uses.
      if (!phone || homes.some((h) => h.phone === phone || h.accountId === a.id)) continue;
      homes.push({ accountId: a.id, meterId, phone, customerName: detail.name });
      break;
    }
  }
  if (homes.length < 2) return { ...outcome, skipped: "The demonstration meters (Communications seed) were not found on accounts with a usable phone" };

  for (const h of homes) console.log("Portal seed: demo customer %s, phone %s (sign in at /portal/%s/sign-in; the code is in the message list)", h.customerName, h.phone, cx.organizationCode);
  const done =!(await missing(api.portal.complaintDesk.get({ id: COMPLAINTS.open }))) && !(await missing(api.portal.complaintDesk.get({ id: COMPLAINTS.resolved })));
  const [h1, h2] = homes as [(typeof homes)[number], (typeof homes)[number]];
  if (!done) {
    const t1 = await signIn(cx, h1.phone);
    const t2 = await signIn(cx, h2.phone);
    if (!t1 || !t2) return { ...outcome, skipped: "A sign-in code could not be read from Communications (is the SMS template seeded?)" };
    const as = (token: string) => createCaller({ db: cx.db, session: null, customerToken: token, clientIp: null });
    const c1 = as(t1);
    const c2 = as(t2);

    const regional = (await api.config.list()).find((s) => s.key === "kernel.regional")!.value as { timeZone: string };
    // The reader's readings (this month, see `readersVisit`), then the customers' own: they disagree.
    // An office reading 20 days ago gives the comparison some history to judge usage by.
    for (const [i, h] of [h1, h2].entries()) {
      const r = READINGS[i]!;
      await api.metering.readings.record({ id: ID(5 + i), meterId: h.meterId, value: Math.round(r.staffValue / 2), readAt: new Date(Date.now() - 20 * day), source: "office" });
      await api.metering.readings.record({ id: r.staff, meterId: h.meterId, value: r.staffValue, readAt: readersVisit(Date.now(), regional.timeZone), source: "technician" });
    }
    await c1.portal.readings.submit({ id: READINGS[0].customer, accountId: h1.accountId, value: READINGS[0].customerValue });
    await c2.portal.readings.submit({ id: READINGS[1].customer, accountId: h2.accountId, value: READINGS[1].customerValue });

    // Complaints.
    await c1.portal.complaints.create({ id: COMPLAINTS.open, category: "leak", accountId: h1.accountId, body: "Water has been running from the pipe by our gate since Sunday." });
    await c2.portal.complaints.create({ id: COMPLAINTS.resolved, category: "billing", accountId: h2.accountId, body: "My last bill looks higher than usual. Please check it." });
  }

  // Staff handling: idempotent by state.
  const desk = api.portal.complaintDesk;
  const open = await desk.get({ id: COMPLAINTS.open });
  if (open.status === "open") {
    if (cx.supervisorId) await desk.assign({ id: COMPLAINTS.open, userId: cx.supervisorId });
    await desk.respond({ id: COMPLAINTS.open, body: "Thank you. A crew will inspect the pipe tomorrow morning." });
    await desk.respond({ id: COMPLAINTS.open, body: "Check valve V-12 on the main before sending the crew.", internal: true });
    await desk.setStatus({ id: COMPLAINTS.open, status: "in_progress", body: "Crew scheduled" });
  }
  const resolved = await desk.get({ id: COMPLAINTS.resolved });
  if (resolved.status === "open") await desk.setStatus({ id: COMPLAINTS.resolved, status: "resolved", body: "We checked the readings: the bill is correct for 30 units. Your next bill will show the new reading." });
  outcome.complaints = 2;

  // The disagreements: leave the first open, settle the second by confirming the reader's reading.
  const second = await api.metering.disagreements.byReading({ readingId: READINGS[1].customer });
  if (second && second.state === "open") await api.metering.disagreements.confirmStaff({ id: second.id, reason: "Dev seed: the reader's photo shows 38 on the dial" });
  outcome.disagreementsOpen = (await api.metering.disagreements.byReading({ readingId: READINGS[0].customer }))?.state === "open" ? 1 : 0;
  outcome.disagreementsResolved = second ? 1 : 0;
  await settle(cx);
  return outcome;
}
