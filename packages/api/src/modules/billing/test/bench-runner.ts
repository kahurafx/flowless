/*
 * TEST-ONLY: one worker process for the NF-11 benchmark (spawned by bench.test.ts with tsx).
 * Like apps/worker it is a plain Node process with its own pool; it loops `runJobs` until no
 * job is left. Protocol: prints READY, waits for a line on stdin, runs, prints a JSON result.
 */
import { createDatabase } from "@flowless/db";
import { createInterface } from "node:readline";
import { runJobs } from "../../../kernel/jobs";
import { jobs } from "../../../wiring";

const url = process.env.BENCH_DATABASE_URL;
if (!url) throw new Error("BENCH_DATABASE_URL must be set");
const batch = Number(process.env.BENCH_BATCH ?? 50);
const concurrency = Number(process.env.BENCH_CONCURRENCY ?? 1);
const { db, close } = createDatabase(url, { max: Math.max(2, concurrency + 1) });

process.stdout.write("READY\n");
for await (const _line of createInterface({ input: process.stdin })) {
  let claimed = 0;
  let failed = 0;
  const started = Date.now();
  for (;;) {
    const r = await runJobs(db, jobs, { batch, concurrency });
    claimed += r.claimed;
    failed += r.failed + r.retrying;
    if (r.claimed === 0) break;
  }
  process.stdout.write(`${JSON.stringify({ claimed, failed, ms: Date.now() - started })}\n`);
  break;
}
await close();
process.exit(0);
