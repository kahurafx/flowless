/*
 * Step 5 of the BWP seed: August, September and October 2026, billed and paid through the product itself
 * (M-02 to M-05, M-10, B-01 to B-04, B-15, B-16, P-01 to P-05, P-07, P-09), planned by `history-plan.ts`.
 * Month by month, oldest first: that month's payments, then each route's readings and billing cycle, then
 * the month's bills are dated into it. November is paid up to the 18th and left unread and unbilled.
 *
 * The one thing the API cannot do is date a bill in the past (Billing dates it today), so `dateBills` moves
 * `issued_on` and `effective_on` of the history's cycle bills through the admin connection (dev only, as
 * seed-collections does). Everything else keeps the day the seed ran as its written-at time.
 *
 * Resumable: a month's payments are done when its bank statement is committed, a route's month when its cycle
 * is closed; every id and reference is derived, so a stopped run carries on where it was.
 */
import { createCaller, createMemoryStorage, jobs, receiveCallback, runJobs } from "@flowless/api";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { fromMinor } from "./balances";
import type { Api, BwpContext } from "./context";
import type { BwpSource } from "./customers";
import { billOf } from "./scenarios-plan";
import {
  buildHistoryPlan,
  darajaTime,
  derivedId,
  dialAt,
  HISTORY_MONTHS,
  isEstimated,
  isHigh,
  issueDate,
  LAST_HISTORY_DATE,
  missFor,
  PAYMENT_MONTHS,
  paymentsFor,
  previousMonthEnd,
  profileOf,
  readingAt,
  statementCsv,
  type HistoryMonth,
  type HistoryPlan,
  type PaymentMonth,
  type PlannedPayment,
} from "./history-plan";

const SHORTCODE = "174379";
/** Calls in flight at once: under the database pool, and writers of one kind queue on a few locks anyway. */
const PARALLEL = 6;
/** Scenario S-1 (U-404): 6 units at 82.50 and the 150.00 standing charge, nothing else. */
const S1_TOTAL = 64_500n;
const STATES = ["open", "reading_window", "validation", "estimation", "calculation", "review", "issue", "deliver", "completeness", "closed"] as const;
type CycleState = (typeof STATES)[number];

/** Stops before anything is written when the history could not be completed. */
export function assertHistoryPrerequisites(): void {
  const missing = ["DATABASE_ADMIN_URL", "PAYMENT_CREDENTIALS_KEY"].filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`The BWP history needs ${missing.join(" and ")} (see .env.example)`);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
  if (today < LAST_HISTORY_DATE) throw new Error(`The BWP history runs to ${LAST_HISTORY_DATE}, which is after today (${today}): a reading or payment cannot be dated in the future`);
}

export async function pool<T>(items: readonly T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: PARALLEL }, async () => {
    while (!failed && next < items.length) {
      try {
        await fn(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  const rejected = (await Promise.allSettled(workers)).find((r) => r.status === "rejected");
  if (rejected) throw rejected.reason;
}

interface Run {
  ctx: BwpContext;
  plan: HistoryPlan;
  /** Account id by number, and the other way round. */
  ids: Map<string, string>;
  numbers: Map<string, string>;
}

async function accountIds(api: Api): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (let after: string | undefined; ; ) {
    const page = await api.accounts.list({ limit: 200, ...(after ? { after } : {}) });
    for (const a of page) ids.set(a.number, a.id);
    if (page.length < 200) return ids;
    after = page.at(-1)!.number;
  }
}

const idOf = (run: Run, number: string) => {
  const id = run.ids.get(number);
  if (!id) throw new Error(`BWP history: account ${number} was not imported`);
  return id;
};

async function allPayments(api: Api) {
  const items = [];
  for (let cursor: string | undefined; ; ) {
    const page = await api.payments.queue({ limit: 200, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    if (!page.nextCursor) return items;
    cursor = page.nextCursor;
  }
}

/** Runs jobs until `waiting` says nothing is left: a failed job comes back after 30 or 60 seconds. */
async function runUntil(run: Run, waiting: () => Promise<number>): Promise<void> {
  let left = await waiting();
  let deadline = Date.now() + 5 * 60_000;
  while (left > 0) {
    // A short lease, so a job a stopped run left claimed is taken again within a minute.
    const result = await runJobs(run.ctx.db, jobs, { batch: 100, leaseSeconds: 60, concurrency: 4 });
    if (result.claimed === 0) await sleep(2_000);
    const now = await waiting();
    if (now < left) deadline = Date.now() + 5 * 60_000;
    else if (Date.now() > deadline) throw new Error(`BWP history: ${now} jobs or payments are not moving; see the exception queue`);
    left = now;
  }
}

/* ---------- payments (P-01, P-04, P-07, P-09) ---------- */

async function payMonth(run: Run, month: PaymentMonth): Promise<void> {
  const { ctx, plan } = run;
  const batchId = derivedId(`statement:${month}`);
  const batch = (await ctx.api.payments.statements.list()).find((s) => s.batchId === batchId);
  if (batch?.committedAt) return;

  const owed = new Map<string, bigint>();
  // As at the end of the month before, so a re-run works out the same amounts.
  await pool(plan.billed, async (number) => owed.set(number, (await ctx.api.billing.balance({ accountId: idOf(run, number), asOf: previousMonthEnd(month) })).balance));
  const planned = paymentsFor(month, new Map(plan.billed.map((n) => [n, owed.get(n)!])));
  const recorded = new Set((await allPayments(ctx.api)).map((p) => p.providerReference));
  const missing = (channel: PlannedPayment["channel"]) => planned.filter((p) => p.channel === channel && !recorded.has(p.reference));

  const mpesa = missing("mpesa");
  if (mpesa.length) {
    const [credentials] = (await ctx.api.payments.credentials.list()).filter((c) => c.provider === "mpesa");
    // The callback token is only shown when it is made, and is kept in memory only.
    const { callbackToken } = credentials?.configured
      ? await ctx.api.payments.credentials.rotateCallbackSecret({ provider: "mpesa", reason: "Dev seed: needed a callback token" })
      : await ctx.api.payments.credentials.set({
          provider: "mpesa",
          expectedVersion: 0,
          reason: "Dev seed: fake sandbox credentials",
          credentials: { environment: "sandbox", shortcode: SHORTCODE, shortcodeType: "paybill", consumerKey: "dev-fake-consumer-key", consumerSecret: "dev-fake-consumer-secret", passkey: "dev-fake-passkey", validationEnabled: false, currency: "KES" },
        });
    if (!callbackToken) throw new Error("BWP history: no M-Pesa callback token");
    await pool(mpesa, async (p) => {
      // No MSISDN: a payment with a payer phone sends a receipt message.
      const rawBody = JSON.stringify({ TransactionType: "Pay Bill", TransID: p.reference, TransTime: darajaTime(p.at), TransAmount: fromMinor(p.amount), BusinessShortCode: SHORTCODE, BillRefNumber: p.number });
      const answered = await receiveCallback(ctx.db, { provider: "mpesa", token: callbackToken, kind: "confirmation", rawBody, headers: {} });
      if (answered.status !== 200) throw new Error(`BWP history: the M-Pesa confirmation ${p.reference} was refused (${answered.status})`);
    });
  }

  const cash = missing("cash");
  if (cash.length) {
    const cashier = await ctx.as("kariuki");
    await pool(cash, (p) => cashier.payments.receipts.record({ id: derivedId(`receipt:${p.reference}`), channel: "cash", reference: p.reference, amount: p.amount, currency: "KES", accountNumber: p.number, receivedAt: p.at, note: "Counter payment (seeded history)" }));
  }

  // Everything sent so far must be posted before the bank statement, whose commit marks the month done.
  const posted = async (wanted: readonly PlannedPayment[]) => {
    const done = new Set((await allPayments(ctx.api)).filter((p) => p.state === "allocated" || p.state === "reconciled").map((p) => p.providerReference));
    return wanted.filter((p) => !done.has(p.reference));
  };
  // Only callbacks not processed yet need the runner; a stopped run may have left some queued.
  const early = planned.filter((p) => p.channel !== "bank");
  await runUntil(run, async () => (await posted(early)).length);
  await ctx.drain();

  const bank = planned.filter((p) => p.channel === "bank");
  if (!bank.length) return;
  const memory = createMemoryStorage();
  const office = createCaller({ db: ctx.db, session: ctx.session, storage: memory.storage });
  if (!batch) {
    const subject = { subjectKind: "payment_statement", subjectId: batchId };
    for (const left of await office.files.list(subject)) await office.files.remove({ id: left.id });
    const bytes = new TextEncoder().encode(statementCsv(bank));
    const id = crypto.randomUUID();
    const { upload } = await office.files.announce({ id, ...subject, fileName: `bank-${month}.csv`, mimeType: "text/csv", sizeBytes: bytes.length });
    memory.putBytes(upload!.url.replace("memory://", ""), bytes);
    await office.files.confirm({ id });
    await office.payments.statements.stage({ batchId, fileId: id });
  }
  await office.payments.statements.commit({ batchId, allowErrors: false });
  const unposted = await posted(planned);
  if (unposted.length) throw new Error(`BWP history: ${unposted.length} payments of ${month} are not posted, first ${unposted[0]!.reference}`);
  await ctx.drain();
}

/* ---------- readings and billing cycles (M-02 to M-05, B-01 to B-04, B-15, B-16) ---------- */

/**
 * Issuing publishes one bill-ready message per invoice. The trigger is read when the event is delivered, so it
 * stays off until the outbox is empty, then goes back on (the product default).
 */
async function withoutBillMessages(ctx: BwpContext, work: () => Promise<void>): Promise<void> {
  const set = async (enabled: boolean) => {
    const current = (await ctx.api.config.list()).find((s) => s.key === "communications.triggers");
    if (!current) throw new Error("BWP history: no communications.triggers setting");
    const value = current.value as { billReady: { enabled: boolean } };
    await ctx.api.config.set({ key: current.key, value: { ...value, billReady: { ...value.billReady, enabled } }, expectedVersion: current.version, reason: "Dev seed: billing history sends no messages" });
  };
  await set(false);
  await work();
  await deliverAll(ctx);
  await set(true);
}

/**
 * Delivers until no event of the organization waits: one a stopped run had claimed comes back after its
 * 60 second lease. On a timeout bill messages stay off (turning them on would message every account).
 */
async function deliverAll(ctx: BwpContext): Promise<void> {
  for (const deadline = Date.now() + 3 * 60_000; ; ) {
    await ctx.drain();
    const [left] = await ctx.admin!.execute<{ n: number }>(sql`select count(*)::int as n from kernel.outbox_event where organization_id = ${ctx.organizationId} and status = 'pending'`);
    if (left!.n === 0) return;
    if (Date.now() > deadline) throw new Error(`BWP history: ${left!.n} events are still waiting; bill messages stay off until a re-run delivers them`);
    await sleep(2_000);
  }
}

async function billMonth(run: Run, month: HistoryMonth, routeIds: readonly string[]): Promise<void> {
  const { ctx, plan } = run;
  const list = async () => (await ctx.api.billing.cycles.list({ period: month, limit: 200 })).filter((c) => c.routeId !== null && routeIds.includes(c.routeId));
  const had = await list();
  if (had.length === routeIds.length && had.every((c) => c.state === "closed")) return;
  const [accountant, technician, supervisor] = [await ctx.as("muthoni"), await ctx.as("mwaura"), await ctx.as("kimani")];
  for (const routeId of routeIds) if (!had.some((c) => c.routeId === routeId)) await accountant.billing.cycles.open({ routeId, period: month });
  const open = (await list()).filter((c) => c.state !== "closed");
  const before = (state: string, limit: CycleState) => STATES.indexOf(state as CycleState) < STATES.indexOf(limit);

  for (const cycle of open) {
    if (before(cycle.state, "calculation")) {
      const tasks = await ctx.api.metering.snapshots.tasks({ snapshotId: cycle.snapshotId! });
      await pool(tasks, async (task) => {
        const account = plan.read.get(run.numbers.get(task.accountId) ?? "");
        if (!account) return;
        const at = readingAt(account.number, month);
        if (isEstimated(account, month)) {
          await technician.metering.attempts.record({ id: derivedId(`attempt:${month}:${account.number}`), servicePointId: task.servicePointId, ...missFor(account.number), attemptedAt: at, cycleDate: cycle.cycleDate });
          return;
        }
        const { reading } = await technician.metering.readings.record({ id: derivedId(`reading:${month}:${account.number}`), meterId: task.meterId!, value: dialAt(account, month), readAt: at, source: "technician" });
        if (reading.cleared) return;
        if (!isHigh(account, month)) throw new Error(`BWP history: the ${month} reading of ${account.number} was flagged ${reading.flags.join(", ")}`);
        await supervisor.metering.readings.approve({ readingId: reading.id, reason: "Seeded history: checked on site, high use confirmed" });
      });
    }
    // Accounts the history leaves out are explained on the cycle, before the jobs are queued (B-04).
    if (before(cycle.state, "review")) {
      const unexplained = [];
      for (let offset = 0; ; offset += 500) {
        const page = await ctx.api.billing.cycles.accounts({ cycleId: cycle.id, outcome: "none", limit: 500, offset });
        unexplained.push(...page.rows);
        if (page.rows.length < 500) break;
      }
      for (const row of unexplained) {
        const reason = plan.excluded.get(run.numbers.get(row.accountId) ?? "");
        if (reason) await accountant.billing.cycles.recordOutcome({ cycleId: cycle.id, accountId: row.accountId, outcome: "excluded", reason });
      }
    }
    // One state at a time up to calculation, which queues the per-account jobs.
    for (let next = STATES.indexOf(cycle.state as CycleState) + 1; next <= STATES.indexOf("calculation"); next += 1) await accountant.billing.cycles.advance({ cycleId: cycle.id, to: STATES[next] as Exclude<CycleState, "open" | "closed"> });
  }

  await withoutBillMessages(ctx, async () => {
    const calculating = (await list()).filter((c) => c.state === "calculation");
    for (const cycle of calculating) await accountant.billing.cycles.retry({ cycleId: cycle.id });
    await runUntil(run, async () => {
      let left = 0;
      for (const cycle of calculating) {
        const { jobs: queued } = await ctx.api.billing.cycles.progress({ cycleId: cycle.id });
        left += queued.queued + queued.running;
      }
      return left;
    });
    for (const cycle of calculating) {
      const progress = await ctx.api.billing.cycles.progress({ cycleId: cycle.id });
      if (progress.byOutcome.exception || progress.byOutcome.none) {
        const first = progress.failures[0];
        throw new Error(`BWP history: ${month} has ${progress.byOutcome.exception} accounts in exception and ${progress.byOutcome.none} without an outcome${first ? `, first ${run.numbers.get(first.accountId)}: ${first.reason}` : ""}`);
      }
    }
  });

  for (const cycle of (await list()).filter((c) => c.state !== "closed")) {
    let state = cycle.state as CycleState;
    const advance = async (to: Exclude<CycleState, "open" | "closed">) => {
      await accountant.billing.cycles.advance({ cycleId: cycle.id, to });
      state = to;
    };
    if (state === "calculation") await advance("review");
    if (state === "review") {
      await accountant.billing.cycles.review.bulkApprove({ cycleId: cycle.id });
      const { pending } = await accountant.billing.cycles.review.queue({ cycleId: cycle.id });
      for (const bill of pending) await accountant.billing.cycles.review.decide({ cycleId: cycle.id, accountId: bill.accountId, decision: "approve", basis: "individual", reason: "Seeded history: checked against the reading" });
    }
    // August and September's flagged bills have been looked at; October's stay open for the tester.
    if (month !== "2026-10") {
      const flagged = await accountant.exceptions.list({ view: "active", type: "READING_EXCEPTION", limit: 500 });
      for (const item of flagged.filter((e) => e.dedupeKey?.startsWith(`billflag:${cycle.id}:`))) await accountant.exceptions.resolve({ id: item.id, note: "Seeded history: bill checked and approved in review" });
    }
    if (state === "review") await advance("issue");
    if (state === "issue") await advance("deliver");
    if (state === "deliver") await advance("completeness");
    await accountant.billing.cycles.close({ cycleId: cycle.id });
  }
  await ctx.drain();
}

/** Dates the month's cycle bills and their ledger rows into the month (dev only; the API dates them today). */
async function dateBills(ctx: BwpContext, month: HistoryMonth): Promise<void> {
  const date = issueDate(month);
  const bills = sql`billing.document d join billing.cycle c
      on c.organization_id = d.organization_id and d.idempotency_key = 'bill:' || c.id::text || ':' || d.account_id::text
    where d.organization_id = ${ctx.organizationId} and c.period = ${month} and c.state = 'closed'`;
  await ctx.admin!.transaction(async (tx) => {
    await tx.execute(sql`update billing.ledger_transaction set effective_on = ${date} where organization_id = ${ctx.organizationId} and effective_on <> ${date} and document_id in (select d.id from ${bills})`);
    await tx.execute(sql`update billing.document set issued_on = ${date} where organization_id = ${ctx.organizationId} and issued_on <> ${date} and id in (select d.id from ${bills})`);
  });
}

/* ---------- self-check ---------- */

/**
 * Reads everything back through the API and throws on any disagreement. It allows for whatever a tester has
 * posted since: every statement row is accounted for, and the ones the history knows are checked against
 * their own sources.
 */
async function check(run: Run, source: BwpSource): Promise<{ bills: number; owing: number; credit: number }> {
  const { ctx, plan } = run;
  const { api } = ctx;
  const problems: string[] = [];
  const paid = new Map<string, bigint>();
  for (const p of await allPayments(api)) if (p.accountId && (p.state === "allocated" || p.state === "reconciled")) paid.set(p.accountId, (paid.get(p.accountId) ?? 0n) + p.amount);
  const billed = new Set(plan.billed);
  const totals = { bills: 0, owing: 0, credit: 0 };
  const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);

  await pool(source.plan.accounts, async (planned) => {
    const accountId = idOf(run, planned.number);
    const [{ balance }, statement, documents] = [await api.billing.balance({ accountId }), await api.billing.statement({ accountId, limit: 1000 }), await api.billing.documents.list({ accountId, limit: 200 })];
    const rows = statement.items;
    const bad = (what: string) => problems.push(`${planned.number}: ${what}`);
    if (sum(rows.map((r) => r.amount)) !== balance) bad("the statement does not add up to the balance");
    if (rows.length && rows.at(-1)!.runningBalance !== balance) bad("the last running balance is not the balance");
    if (sum(rows.filter((r) => r.entryType === "opening_balance").map((r) => r.amount)) !== planned.openingMinor) bad("the opening balance is not the file's");
    if (sum(rows.filter((r) => r.documentId).map((r) => r.amount)) !== sum(documents.map((d) => d.total))) bad("the ledger and the documents disagree");
    if (-sum(rows.filter((r) => !r.documentId && (r.entryType === "payment" || r.entryType === "reversal")).map((r) => r.amount)) !== (paid.get(accountId) ?? 0n)) bad("the ledger and the payments disagree");
    for (const row of rows) {
      const document = row.documentId ? documents.find((d) => d.id === row.documentId) : undefined;
      if (document && document.issuedOn !== row.effectiveOn) bad(`document ${document.number} and its ledger row have different dates`);
    }
    if (billed.has(planned.number)) {
      for (const month of HISTORY_MONTHS) {
        if (!documents.some((d) => d.periodTo?.startsWith(month) && d.issuedOn === issueDate(month))) bad(`no bill for ${month}`);
      }
    }
    totals.bills += documents.filter((d) => HISTORY_MONTHS.some((m) => d.issuedOn === issueDate(m))).length;
    if (balance > 0n) totals.owing += 1;
    if (balance < 0n) totals.credit += 1;
  });
  for (const month of HISTORY_MONTHS) {
    const closed = (await api.billing.cycles.list({ period: month, state: "closed", limit: 200 })).length;
    if (closed !== source.plan.routes.length) problems.push(`${month}: ${closed} of ${source.plan.routes.length} cycles closed`);
  }
  const six = billOf(plan, 6);
  if (six) {
    const invoices = await api.billing.documents.list({ accountId: idOf(run, six.number), kind: "invoice", limit: 200 });
    const total = invoices.find((d) => d.periodTo?.startsWith(six.month) && d.issuedOn === issueDate(six.month))?.total;
    if (total !== S1_TOTAL) problems.push(`${six.number}: the 6-unit bill of ${six.month} is ${total === undefined ? "missing" : fromMinor(total)}, expected ${fromMinor(S1_TOTAL)}`);
  }
  if (problems.length) throw new Error(`BWP history self-check failed (${problems.length}):\n${problems.sort().slice(0, 20).join("\n")}`);
  return totals;
}

/* ---------- the step ---------- */

/** Seeds the history and returns the lines to print: account numbers only, never a name or a phone. */
export async function seedBwpHistory(ctx: BwpContext, source: BwpSource): Promise<string[]> {
  const started = Date.now();
  if (!ctx.admin) throw new Error("BWP history needs DATABASE_ADMIN_URL");
  const plan = buildHistoryPlan(source.plan);
  const ids = await accountIds(ctx.api);
  const run: Run = { ctx, plan, ids, numbers: new Map([...ids].map(([number, id]) => [id, number])) };
  const routes = await ctx.api.hierarchy.routes({ includeArchived: false });
  const routeIds = source.plan.routes.map(({ routeCode }) => {
    const route = routes.find((r) => r.code === routeCode);
    if (!route) throw new Error(`BWP history: no route ${routeCode}`);
    return route.id;
  });

  for (const month of PAYMENT_MONTHS) {
    await payMonth(run, month);
    if (month !== "2026-11") {
      await billMonth(run, month, routeIds);
      await dateBills(ctx, month);
    }
    console.log("  history %s done (%ds)", month, Math.round((Date.now() - started) / 1000));
  }

  const totals = await check(run, source);
  const aging = await ctx.api.reports.run({ key: "billing.receivables_aging" });
  const channels = new Map<string, number>();
  for (const p of await allPayments(ctx.api)) channels.set(p.channel, (channels.get(p.channel) ?? 0) + 1);
  const exceptions = new Map<string, number>();
  for (const row of (await ctx.api.exceptions.summary()).open) exceptions.set(row.type, (exceptions.get(row.type) ?? 0) + row.count);
  const messages = await ctx.api.communications.messages.list({ limit: 200 });
  const profile = (wanted: string) => plan.billed.filter((n) => profileOf(n) === wanted).slice(0, 3).join(", ");
  const counts = (map: Map<string, number>) => [...map].sort().map(([key, n]) => `${key} ${n}`).join(", ") || "none";

  return [
    `History August to October 2026, checked: ${totals.bills} bills, ${totals.owing} accounts owing, ${totals.credit} in credit; November is open`,
    `  Payments: ${counts(channels)}`,
    `  Ageing: ${aging.rows.map((r) => `${r.bucket} ${fromMinor(r.outstanding as bigint)} (${r.accounts} accounts)`).join(", ")}`,
    `  Open exceptions: ${counts(exceptions)}`,
    `  Messages: ${messages.length}${messages.length === 200 ? " or more" : ""}`,
    ...Object.entries(plan.scenarios).map(([scenario, numbers]) => `  ${scenario}: ${numbers.join(", ")}`),
    ...(["full", "over", "partial", "lapsed", "late", "never"] as const).map((p) => `  payer ${p}: ${profile(p)}`),
    `  History step took ${Math.round((Date.now() - started) / 1000)}s`,
  ];
}
