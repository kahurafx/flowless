// The background process (K-09, NF-12, NF-24): delivers outbox events to their consumers
// and runs queued jobs until stopped. Runs as the app database role; every consumer and
// job works inside its organization (RLS). Failures end up in the exception queue, and so
// do approvals past their SLA (K-05), work orders past their due time (W-02) and accounts stuck in NEW or PENDING_PAYMENT (C-06), checked
// once a minute (so are the bulk meter reading jobs the schedules ask for, M-12; the daily collections run is queued by the same pass, once per organization and day); signed webhooks (K-11) are delivered, with retries, on every pass; data-quality findings the organization chose to raise (C-12) are swept hourly; yesterday's payment reconciliation is queued (once per organization and day) hourly.
import { consumers, deliverDueWebhooks, dispatchOutbox, escalateApprovals, jobs, runJobs, scheduleReconciliation, sweepDataQuality, sweepMessageDelivery, sweepOverdueWorkOrders, sweepProviderPolling, sweepLowStock, sweepMeterConsistency, scheduleCollections, scheduleNrw, sweepStaleAccounts, sweepBulkReadingJobs, work } from "@flowless/api";
import { createDatabase } from "@flowless/db";
import { setTimeout as sleep } from "node:timers/promises";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must be set (see .env.example)");

const BATCH = Number(process.env.WORKER_BATCH ?? 50);
const JOB_BATCH = Number(process.env.WORKER_JOB_BATCH ?? 5);
// Jobs of one claimed batch run this many at a time (P5-8); raise both for a billing run.
const JOB_CONCURRENCY = Number(process.env.WORKER_JOB_CONCURRENCY ?? 1);
const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 1000);
const ESCALATE_EVERY_MS = 60_000;
const DATA_QUALITY_EVERY_MS = Number(process.env.WORKER_DATA_QUALITY_EVERY_MS ?? 3_600_000);
const RECONCILE_EVERY_MS = Number(process.env.WORKER_RECONCILE_EVERY_MS ?? 3_600_000);
const CONSISTENCY_EVERY_MS = Number(process.env.WORKER_CONSISTENCY_EVERY_MS ?? 86_400_000);
let lastEscalation = 0;
let lastReconcile = 0;
let lastDataQuality = 0;
let lastConsistency = 0;

const { db, close } = createDatabase(url, { max: Math.max(4, JOB_CONCURRENCY + 2) });
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...fields }));
log({ msg: "worker started", consumers: consumers.map((c) => c.name), jobs: jobs.map((j) => j.type) });

while (!stop.signal.aborted) {
  try {
    const events = await dispatchOutbox(db, consumers, { batch: BATCH });
    if (events.claimed) log({ msg: "events", ...events });
    const hooks = await deliverDueWebhooks(db, { batch: BATCH });
    if (hooks.claimed) log({ msg: "webhooks", ...hooks });
    const ran = await runJobs(db, jobs, { batch: JOB_BATCH, concurrency: JOB_CONCURRENCY });
    if (ran.claimed) log({ msg: "jobs", ...ran });
    if (Date.now() - lastEscalation >= ESCALATE_EVERY_MS) {
      lastEscalation = Date.now();
      const escalated = await escalateApprovals(db);
      if (escalated) log({ msg: "approvals escalated", escalated });
      const overdue = await sweepOverdueWorkOrders(db);
      if (overdue) log({ msg: "work orders overdue", overdue });
      const polls = await sweepProviderPolling(db);
      if (polls) log({ msg: "payment status polls queued", polls });
      const deliveries = await sweepMessageDelivery(db);
      if (deliveries) log({ msg: "message delivery sweeps queued", deliveries });
      const lowStock = await sweepLowStock(db);
      if (lowStock) log({ msg: "low-stock exceptions raised", lowStock });
      const collections = await scheduleCollections(db);
      if (collections) log({ msg: "daily collections runs queued", collections });
      const bulkJobs = await sweepBulkReadingJobs(db, work);
      if (bulkJobs) log({ msg: "bulk reading jobs raised", bulkJobs });
      const nrw = await scheduleNrw(db);
      if (nrw) log({ msg: "daily water balance runs queued", nrw });
      const stale = await sweepStaleAccounts(db);
      if (stale) log({ msg: "stale accounts raised", stale });
    }
    if (Date.now() - lastDataQuality >= DATA_QUALITY_EVERY_MS) {
      lastDataQuality = Date.now();
      const quality = await sweepDataQuality(db);
      if (quality) log({ msg: "data-quality exceptions raised", quality });
    }
    if (Date.now() - lastConsistency >= CONSISTENCY_EVERY_MS) {
      lastConsistency = Date.now();
      const mismatches = await sweepMeterConsistency(db);
      if (mismatches) log({ msg: "meter consistency exceptions raised", mismatches });
    }
    if (Date.now() - lastReconcile >= RECONCILE_EVERY_MS) {
      lastReconcile = Date.now();
      const queued = await scheduleReconciliation(db);
      if (queued) log({ msg: "daily payment reconciliations queued", queued });
    }
    // A full batch means more may be waiting: go again without pausing.
    if (events.claimed < BATCH && hooks.claimed < BATCH && ran.claimed < JOB_BATCH) await sleep(IDLE_MS, undefined, { signal: stop.signal }).catch(() => {});
  } catch (error) {
    // The database is unreachable or the claim failed: say so and keep trying.
    log({ msg: "worker loop failed", error: error instanceof Error ? error.message : String(error) });
    await sleep(5 * IDLE_MS, undefined, { signal: stop.signal }).catch(() => {});
  }
}

log({ msg: "worker stopping" });
await close();
