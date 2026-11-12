// Dev data for Collections (Phase 10), for MAJISAFI. Written through the real API as the owner. It needs Accounts, Tariffs and
// Billing; Work Orders and Payments add to it when licensed. Overdue bills are issued with a past due date (`dueOn`), so no
// backdating is needed. Contents:
//  - the setting `collections.rules` switched on (reminder 7 days, final notice 21, collector visit 30, disconnection list 45)
//    and one evaluation run, which makes the collector tasks and sends the reminders;
//  - overdue accounts across the ageing buckets (15, 40, 50, 60, 75 and 120 days);
//  - a commitment in good standing (Grace Wambui) and a DEFAULTED one (Lucy Naliaka);
//  - accounts kept off the disconnection list for each reason: the commitment, an open dispute (Patrick Omondi, with a
//    rebate waiting for its approval), a pending payment claim (the account named in Payments' seeded claim) and an open
//    reading disagreement (Peter Njoroge, from the Portal seed);
//  - Mary Akinyi (75 days) and Esther Chebet (60) eligible for disconnection, Esther with a disconnection job raised through
//    Work Orders (a service request waiting for the crew);
//  - a write-off request for Alice Njeri's old debt, waiting for approval.
// Keys for "already there": the bill due dates, fixed ids for commitments, the dispute and the write-off. A second run changes
// nothing.
import { createCaller } from "@flowless/api";
import type { Database } from "@flowless/db";
import { addDays, todayIn } from "@flowless/shared-types";
import { sql } from "drizzle-orm";

type Api = ReturnType<typeof createCaller>;

export interface CollectionsSeedContext {
  api: Api;
  drain: () => Promise<unknown>;
  technicianId: string | null;
  /** The owner-role connection, only to date the overdue bills in the past (an invoice cannot be due before it is issued); without it the seed stops with a log line. */
  admin: Database | null;
}

export interface CollectionsSeedOutcome {
  bills: number;
  tasks: number;
  commitments: number;
  disputes: number;
  skipped: string | null;
}

const ID = (n: number) => `5eed1100-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Who is overdue by how long, and why they matter to the demo. */
const OVERDUE: { name: string; days: number; note: string }[] = [
  { name: "Mary Akinyi", days: 75, note: "eligible for disconnection" },
  { name: "Esther Chebet", days: 60, note: "eligible, disconnection job raised" },
  { name: "Grace Wambui", days: 50, note: "commitment in good standing" },
  { name: "Lucy Naliaka", days: 50, note: "commitment defaulted" },
  { name: "Patrick Omondi", days: 50, note: "open dispute, rebate awaiting approval" },
  { name: "Peter Njoroge", days: 50, note: "open reading disagreement (Portal seed)" },
  { name: "Tabitha Wangari", days: 40, note: "collector visit, below the disconnection stage" },
  { name: "Alex Njenga", days: 15, note: "reminder stage" },
  { name: "Alice Njeri", days: 120, note: "write-off candidate" },
];

export async function seedCollectionsData(cx: CollectionsSeedContext): Promise<CollectionsSeedOutcome> {
  const { api } = cx;
  const outcome: CollectionsSeedOutcome = { bills: 0, tasks: 0, commitments: 0, disputes: 0, skipped: null };
  const licensed = await api.entitlements.list();
  for (const m of ["collections", "accounts", "tariffs", "billing"]) if (!licensed.includes(m as never)) return { ...outcome, skipped: `${m} is not licensed` };
  if (!cx.admin) return { ...outcome, skipped: "DATABASE_ADMIN_URL is not set (needed to date the overdue bills in the past)" };
  const today = todayIn("Africa/Nairobi");
  // The tariff versions are dated four months back, so last month prices; the baseline reading is the month before it.
  const month = (back: number) => {
    const d = new Date(`${today.slice(0, 7)}-15T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - back);
    return d.toISOString().slice(0, 7);
  };
  const period = month(1);
  const before = month(2);

  const accounts = new Map((await api.accounts.list({ limit: 200 })).map((a) => [a.customerName, a]));
  const usage = (await api.tariffs.invoiceTypes.list()).find((t) => t.code === "usage");
  if (!usage) return { ...outcome, skipped: "the `usage` invoice type is missing (run the Accounts seed first)" };

  /* ---------- rules on ---------- */
  const rules = (await api.config.list()).find((s) => s.key === "collections.rules");
  if (rules) {
    await api.config.set({
      key: rules.key,
      value: {
        enabled: true,
        stages: [
          { key: "reminder", name: "Reminder", action: "reminder", minDaysOverdue: 7 },
          { key: "final_notice", name: "Final notice", action: "final_notice", minDaysOverdue: 21 },
          { key: "collector_visit", name: "Collector visit", action: "collector_task", minDaysOverdue: 30 },
          { key: "disconnection", name: "Disconnection list", action: "disconnection_list", minDaysOverdue: 45 },
        ],
      },
      expectedVersion: rules.version,
    });
  }

  /* ---------- overdue bills ---------- */
  const documentOf = new Map<string, string>();
  for (const spec of OVERDUE) {
    const account = accounts.get(spec.name);
    if (!account) continue;
    const detail = (await api.accounts.get({ id: account.id })) as { categoryId?: string | null };
    if (!detail.categoryId) continue;
    const have = await api.billing.documents.list({ accountId: account.id, limit: 20 });
    const ours = have.find((d) => d.dueOn === addDays(today, -spec.days));
    if (ours) {
      documentOf.set(spec.name, ours.id);
      continue;
    }
    // An account with documents from another seed (or an earlier run on another day) is left alone.
    if (have.some((d) => d.dueOn && d.dueOn < today)) continue;
    const issued: unknown = await api.billing.invoices.issueUsage({
      idempotencyKey: `seed-collections-bill-${spec.name}`,
      accountId: account.id,
      categoryId: detail.categoryId,
      invoiceTypeId: usage.id,
      period,
      reading: { dial: 140 },
      readings: [{ period: before, kind: "actual", dial: 100 }],
    } as never).catch((error: unknown) => ({ outcome: "error", message: (error instanceof Error ? error.message : String(error)) + ((error as { cause?: { message?: string } }).cause?.message ? ` | ${(error as { cause: { message: string } }).cause.message}` : "") }));
    if ((issued as { outcome?: string }).outcome === "issued") {
      const id = (issued as unknown as { document: { id: string } }).document.id;
      // Dev-only backdating (the same way Accounts' seed ages its stale rows): issued and due in the past.
      await cx.admin.execute(sql`update billing.document set issued_on = ${addDays(today, -spec.days - 14)}::date, due_on = ${addDays(today, -spec.days)}::date where id = ${id}`);
      outcome.bills += 1;
      documentOf.set(spec.name, id);
    } else console.log("Collections seed: no bill for %s (%s)", spec.name, JSON.stringify(issued).slice(-400));
  }
  await cx.drain();

  /* ---------- commitments: one in good standing, one defaulted ---------- */
  const daniel = accounts.get("Grace Wambui");
  if (daniel && documentOf.has("Grace Wambui")) {
    await api.collections.commitments.create({ id: ID(1), accountId: daniel.id, kind: "single_promise", total: 3_000n, installments: [{ dueOn: addDays(today, 14), amount: 3_000n }], note: "Dev seed: promised to pay in two weeks" });
    outcome.commitments += 1;
  }
  const lucy = accounts.get("Lucy Naliaka");
  if (lucy && documentOf.has("Lucy Naliaka")) {
    await api.collections.commitments.create({ id: ID(2), accountId: lucy.id, kind: "single_promise", total: 3_000n, startsOn: addDays(today, -20), installments: [{ dueOn: addDays(today, -10), amount: 3_000n }], note: "Dev seed: promised to pay, did not" });
    await api.collections.commitments.check();
    outcome.commitments += 1;
  }

  /* ---------- the daily evaluation: tasks, reminders ---------- */
  await api.collections.runs.evaluate({});
  await cx.drain();
  outcome.tasks = (await api.collections.tasks.list({ limit: 200, offset: 0 })).length;

  /* ---------- a dispute with a rebate awaiting approval ---------- */
  const patrick = accounts.get("Patrick Omondi");
  const patrickDoc = documentOf.get("Patrick Omondi");
  if (patrick && patrickDoc) {
    const dispute = await api.collections.disputes.open({ id: ID(3), accountId: patrick.id, billDocumentId: patrickDoc, summary: "Customer says the reading was taken from the neighbour's meter" });
    if (dispute.status === "open") {
      await api.collections.disputes.decide({ id: ID(3), outcome: "partly", rebate: { kind: "percent", bp: 2500 }, reasonCode: "METER_FAULT", note: "Dev seed: the dial photo does not match the account's meter; a quarter of the bill is waived" } as never);
    }
    outcome.disputes += 1;
  }

  /* ---------- a pending payment claim keeps its account off the list ---------- */
  if (licensed.includes("payments")) {
    const claim = (await api.payments.claims.list({ status: "open", limit: 5 }))[0];
    if (claim) console.log("Collections seed: account %s has a pending payment claim (%s), so it is kept off the disconnection list", claim.accountNumber, claim.transactionCode);
  }

  /* ---------- a disconnection job for Esther Chebet ---------- */
  const esther = accounts.get("Esther Chebet");
  if (esther && licensed.includes("work-orders")) {
    const task = (await api.collections.tasks.list({ accountId: esther.id, limit: 20, offset: 0 })).find((t) => t.action === "disconnection_list" && t.status === "open");
    if (task) await api.collections.disconnection.raiseJobs({ taskIds: [task.id], ...(cx.technicianId ? { assigneeId: cx.technicianId } : {}) });
  }

  /* ---------- a write-off request waiting for its approval ---------- */
  const samson = accounts.get("Alice Njeri");
  if (samson && documentOf.has("Alice Njeri")) {
    const position = (await api.collections.writeOffs.position({ accountId: samson.id })) as { owing?: bigint; balance?: bigint };
    const amount = position.owing ?? position.balance;
    if (amount && amount > 0n) {
      await api.collections.writeOffs.request({ id: ID(4), kind: "write_off", accountId: samson.id, amount, reasonCode: "UNCOLLECTABLE", note: "Dev seed: the customer left the area four months ago and cannot be traced" });
    }
  }
  await cx.drain();
  return outcome;
}
