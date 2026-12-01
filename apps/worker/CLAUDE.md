# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## `worker`

The background process (NF-12): the outbox dispatcher (K-09) and the job runner. Failures end up in the exception queue (NF-24).

- `src/main.ts`: loops `dispatchOutbox(db, consumers)` and `runJobs(db, jobs)` from `@flowless/api` until SIGINT/SIGTERM, one JSON log line per batch (`WORKER_JOB_BATCH`, default 5 jobs; jobs are leased 15 minutes and renew with `heartbeat`). Polls every `WORKER_IDLE_MS` (default 1000) and goes again at once after a full batch (`WORKER_BATCH`, default 50). Once a minute it also runs `escalateApprovals(db)`, which moves approvals past their SLA into the exception queue (K-05). Once an hour (`WORKER_DATA_QUALITY_EVERY_MS`, default 3600000) it runs `sweepDataQuality(db)`, which raises the data-quality findings an organization opted into as `DATA_QUALITY` exceptions (C-12). Connects with `DATABASE_URL` (the app role): no RLS bypass; consumers run inside their event's tenant.
- `src/replay.ts` (`pnpm --filter worker replay -- --consumer <name> --organization <id> [--since <date>]`): re-delivers processed events to one consumer with `replay: true`. A bare `--since` date starts at the organization's midnight (NF-33); an ISO instant is taken as given.
- Holds no business logic: events, consumers, jobs and the runners live in `packages/api` (`kernel/events.ts`, `kernel/consumers.ts` filled by `src/wiring.ts`, `kernel/jobs.ts`, `kernel/job-registry.ts`), so tests drive them directly. Several workers may run at once; claims use `FOR UPDATE SKIP LOCKED` with a lease.
- `pnpm dev` (root) starts it with `tsx watch`; `pnpm --filter worker start` runs it once.
- Billing runs (P5-4, B-07): `billing.bill_account` (one job per cycle account, `maxAttempts` 3) and the consumer `billing.bill_on_reading` arrive through `wiring.ts` with no worker change. Raise `WORKER_JOB_BATCH` (for example 50) and run several workers for large cycles; each job is one short transaction, and a failure becomes a visible exception outcome without stopping siblings.
- Payments (P6-4): `payments.process_callback` arrives through `wiring.ts` with no worker change. The worker needs `PAYMENT_CREDENTIALS_KEY` (loaded from the root `.env`) to open provider credentials.
