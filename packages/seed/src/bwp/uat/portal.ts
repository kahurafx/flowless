// Portal (U-1100 to U-1113) and reading disagreements (U-313): branding, claim codes for customers without a
// phone, two demonstration customers with complaints, and their meter readings against the reader's. The
// customers act through the real portal, signed in by the code in the fake provider's message. Claim codes go
// to a gitignored file, never to the console.
import { appendFileSync } from "node:fs";
import { createCaller } from "@flowless/api";
import { octoberDial, scenarioId } from "../scenarios-plan";
import { baseUnits } from "../history-plan";
import { settle, type AccountRef, type Uat } from "./shared";

const CLAIM_FILE = new URL("../../../data/bwp/uat-claim-codes.txt", import.meta.url);
const day = 86_400_000;
const DISPUTE_DAYS = 45;

/** Signs a customer in with a one-time code, read from the message the fake provider recorded. */
async function signIn(uat: Uat, phone: string) {
  const { ctx } = uat;
  const open = createCaller({ db: ctx.db, session: null, customerToken: null, clientIp: null });
  const started = await open.portal.public.otpRequest({ orgCode: "bwp", phone });
  await settle(ctx);
  const [message] = (await ctx.api.communications.messages.list({ limit: 200 })).filter((m) => m.templateKey === "portal.otp" && m.recipient === phone);
  const body = message ? ((await ctx.api.communications.messages.get({ messageId: message.id })).message.body ?? "") : "";
  const code = /\b(\d{4,8})\b/.exec(body)?.[1];
  if (!code) throw new Error("BWP UAT data: no sign-in code in the message list (is the portal template there?)");
  const verified = await open.portal.public.otpVerify({ orgCode: "bwp", challengeId: started.challengeId, code });
  if (!verified.ok) throw new Error("BWP UAT data: the sign-in code was refused");
  return createCaller({ db: ctx.db, session: null, customerToken: verified.token, clientIp: null });
}

export async function seedPortal(uat: Uat): Promise<void> {
  const { ctx, picks, sheet, history } = uat;
  const { api } = ctx;

  const branding = await api.portal.branding.get();
  if (!branding.supportPhone) {
    await api.portal.branding.set({ displayName: "Bibirioni Water Project", logoUrl: null, primaryColor: null, accentColor: null, supportPhone: "+254700000000", supportEmail: "help@bwp.test", termsText: null });
  }

  /* ---------- claim codes (U-1102): for two customers without a phone; each is valid for 72 hours ---------- */
  for (const number of picks.dataQuality.noPhone.slice(0, 2)) {
    const account = await uat.account(number);
    if ((await api.portal.claims.list({ customerId: account.customerId })).length) continue;
    const made = await (await ctx.as("wairimu")).portal.claims.issue({ customerId: account.customerId, reason: "no_phone" });
    appendFileSync(CLAIM_FILE, `${new Date().toISOString()} account ${number}: ${made.code}\n`);
  }

  // BWP's history bills are dated the 28th of August to October: a longer window keeps October's inside it for a
  // while (U-1108), and a photo is optional because a dev database has no file storage. Set once.
  const dispute = (await api.config.list()).find((s) => s.key === "portal.readingDispute")!;
  if (!dispute.latestVersion) {
    await api.config.set({ key: "portal.readingDispute", value: { windowDays: DISPUTE_DAYS, photoRequired: false, perDayLimit: 10 }, expectedVersion: 0, reason: "UAT: history bills are weeks old and there is no file storage" });
  }

  /* ---------- the two demonstration customers ---------- */
  const first = await uat.account(picks.collections.disagreement);
  const second = await uat.account(picks.portal.demo);
  const homes = [
    // Far above what the days between explain: stays open.
    { account: first, key: "open", offset: 60, category: "leak", complaint: "Water has been running from the pipe by our gate since Sunday." },
    // Below the reader's figure: resolved by the supervisor.
    { account: second, key: "resolved", offset: -8, category: "billing", complaint: "My last bill looks higher than usual. Please check it." },
  ] as const;
  const customerReading = (key: string) => scenarioId(`reading:customer:${key}`);
  const complaint = (key: string) => scenarioId(`complaint:${key}`);
  const exists = (p: Promise<unknown>) => p.then(() => true, () => false);

  for (const home of homes) {
    if (await exists(api.portal.complaintDesk.get({ id: complaint(home.key) }))) continue;
    const account: AccountRef = home.account;
    const installation = (await api.metering.installations.list({ servicePointId: account.servicePointId })).find((i) => !i.removedAt)!;
    // The reader's figure two days ago, then the customer's own: they disagree.
    const reader = octoberDial(history, account.number) + Math.max(12, baseUnits(account.number, "domestic"));
    await (await ctx.as("mwaura")).metering.readings.record({ id: scenarioId(`reading:staff:${home.key}`), meterId: installation.meterId, value: reader, readAt: new Date(Date.now() - 2 * day), source: "technician" });
    const customer = await signIn(uat, account.phone!);
    await customer.portal.readings.submit({ id: customerReading(home.key), accountId: account.id, value: reader + home.offset });
    await customer.portal.complaints.create({ id: complaint(home.key), category: home.category, accountId: account.id, body: home.complaint });
    await settle(ctx);
  }

  const open = await api.portal.complaintDesk.get({ id: complaint("open") });
  if (open.status === "open") {
    const desk = (await ctx.as("wairimu")).portal.complaintDesk;
    await desk.assign({ id: open.id, userId: ctx.userIds.get("kimani")! });
    await desk.respond({ id: open.id, body: "Thank you. A crew will inspect the pipe tomorrow morning." });
    await desk.respond({ id: open.id, body: "Check the valve on the main before sending the crew.", internal: true });
    await desk.setStatus({ id: open.id, status: "in_progress", body: "Crew scheduled" });
  }
  const done = await api.portal.complaintDesk.get({ id: complaint("resolved") });
  if (done.status === "open") {
    await (await ctx.as("wairimu")).portal.complaintDesk.setStatus({ id: done.id, status: "resolved", body: "We checked the readings: the bill is correct. Your next bill will show the new reading." });
  }
  const disagreement = await api.metering.disagreements.byReading({ readingId: customerReading("resolved") });
  if (disagreement?.state === "open") await (await ctx.as("kimani")).metering.disagreements.confirmStaff({ id: disagreement.id, reason: "The reader's photo shows the higher figure on the dial" });
  await settle(ctx);
  if ((await api.metering.disagreements.byReading({ readingId: customerReading("open") }))?.state !== "open") throw new Error("BWP UAT data: the open reading disagreement is not open");

  sheet.add("U-1100", "Customer, at /portal/bwp/sign-in", `Phone ${first.phone} (account ${first.number}) or ${second.phone} (account ${second.number}); the code is in the message list (Communications, as wairimu)`);
  sheet.add("U-1101", "Customer", `Phone ${first.phone} (account ${first.number}): the lockout stays away from the account the next scenarios use`);
  sheet.add(["U-1103", "U-1104", "U-1107", "U-1109"], "Customer", `Account ${second.number}, phone ${second.phone}`);
  sheet.add("U-1106", "Customer", `Signed in as account ${second.number}, claim code UATSUSP003; staff then review it (Payments, Claims)`);
  sheet.add("U-1102", "Customer", `Codes in packages/seed/data/bwp/uat-claim-codes.txt (accounts ${picks.dataQuality.noPhone.slice(0, 2).join(", ")}; 72 hours). Later, issue a new one on the customer page as wairimu`);
  sheet.add("U-1110", "mumbi@bwp.test", `Complaint in progress from account ${first.number}; resolved one from account ${second.number}`);
  sheet.add("U-1111", "mumbi@bwp.test", `Disable the sign-in of account ${first.number} (after U-1101 and U-1110), not of ${second.number}`);
  sheet.add("U-1112", "Customer", `Signed in as account ${second.number}, try a bill of account ${first.number}`);
  const bills = (await api.billing.documents.list({ accountId: second.id, kind: "invoice", limit: 50 })).map((d) => ({ number: d.number, on: d.issuedOn }));
  const inside = bills.find((b) => b.on.startsWith("2026-10"));
  const outside = bills.find((b) => b.on.startsWith("2026-08"));
  const until = new Date(Date.parse("2026-10-28T00:00:00Z") + DISPUTE_DAYS * day).toISOString().slice(0, 10);
  sheet.add("U-1108", "Customer", `Account ${second.number}: dispute bill ${inside?.number} (inside the ${DISPUTE_DAYS}-day window until ${until}; high priority needs a photo, so it is normal), then bill ${outside?.number} (outside: not refused by design, the reading is taken at normal priority and the page says the bill is past the fast-check period)`);
  sheet.add("U-313", "kimani", `Open disagreement on account ${first.number}; resolved one on account ${second.number}`);
}
