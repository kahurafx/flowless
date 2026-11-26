// Dev data for Data migration (Phase 8), for MAJISAFI. Written through the real API as the owner: a small tier B
// batch loaded from committed CSV files (`packages/seed/data/migration`, the Phase 8 sample set under the legacy-id
// prefix `MG-`, with its own codes, names and numbers so it never collides with the accounts, tariffs and
// customers the other seeds make), one legacy variance accepted (account MG-1009) and one left open (MG-1012),
// a NO_BASELINE scan, and a second batch with the parallel-run comparison file. The files are put in an in-memory
// store and staged in-process (a dev database has no object storage); validation and commit run as jobs, as the
// worker would. Every step looks first (fixed batch ids, the batch's own state), so a re-run changes nothing.
import { createCaller, createMemoryStorage, jobs, runJobs, stageBatch, type Session } from "@flowless/api";
import { withTenant, type Database } from "@flowless/db";
import { readFileSync } from "node:fs";

type Api = ReturnType<typeof createCaller>;

export interface MigrationSeedContext {
  api: Api;
  /** The owner's session: file calls need a caller that knows the in-memory store. */
  session: Session;
  organizationId: string;
  db: Database;
  drain: () => Promise<unknown>;
}

export interface MigrationSeedOutcome {
  /** Migration or a module the demo needs is not licensed: nothing was done. */
  skipped: string | null;
  batches: number;
  accounts: number;
  varianceAccepted: number;
  varianceOpen: number;
}

const NEEDS = ["migration", "accounts", "tariffs", "metering", "billing", "payments"] as const;
const BATCHES = {
  history: { id: "5eed0800-0000-4000-8000-000000000001", name: "Demo: Kahawa West legacy export (tier B)", tier: "B" as const },
  comparison: { id: "5eed0800-0000-4000-8000-000000000002", name: "Demo: parallel-run comparison, January and February 2024", tier: "A" as const },
};
const HISTORY_FILES = ["hierarchy", "categories", "tariffs", "charge_items", "customers", "contacts", "accounts", "service_points", "meters", "last_readings", "opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history"] as const;
const COMPARISON_FILES = ["parallel_run_legacy"] as const;
/** The account whose 50.00 difference the demo accepts; MG-A5 stays 25.00 short, open. */
const ACCEPTED = "MG-A2";
const OPEN = "MG-A5";

const sample = (name: string) => readFileSync(new URL(`../data/migration/${name}.csv`, import.meta.url));
const memory = createMemoryStorage();
const sampleFiles = (names: readonly string[]) => names.map((name) => ({ name: `${name}.csv`, bytes: sample(name) }));

export type ImportContext = Pick<MigrationSeedContext, "api" | "session" | "organizationId" | "db" | "drain">;

async function settle(cx: ImportContext) {
  for (let i = 0; i < 30; i += 1) {
    await cx.drain();
    const result = await runJobs(cx.db, jobs, { batch: 20 });
    if (result.claimed === 0) break;
  }
  await cx.drain();
}

/** Takes a batch from wherever it stopped to committed (or finds it already there). */
export async function importBatch(cx: ImportContext, spec: { id: string; name: string; tier: "A" | "B" | "C" }, sources: readonly { name: string; bytes: Buffer }[]) {
  const { api } = cx;
  const files = createCaller({ db: cx.db, session: cx.session, storage: memory.storage });
  await api.migration.batches.create({ id: spec.id, name: spec.name, tier: spec.tier });
  for (let step = 0; step < 8; step += 1) {
    const batch = await api.migration.batches.get({ batchId: spec.id });
    switch (batch.status) {
      case "uploading": {
        const uploaded = await files.files.list({ subjectKind: "import_batch", subjectId: spec.id }).catch(() => []);
        for (const { name: fileName, bytes } of sources) {
          if (uploaded.some((f) => f.fileName === fileName)) continue;
          const id = crypto.randomUUID();
          const { upload } = await files.files.announce({ id, subjectKind: "import_batch", subjectId: spec.id, fileName, mimeType: "text/csv", sizeBytes: bytes.length });
          memory.putBytes(upload!.url.replace("memory://", ""), bytes);
          await files.files.confirm({ id });
        }
        await stageBatch({ organizationId: cx.organizationId, withTenant: (fn) => withTenant(cx.db, cx.organizationId, fn) }, memory.storage, spec.id);
        break;
      }
      case "staged":
        await api.migration.batches.validate({ batchId: spec.id });
        await settle(cx);
        break;
      case "validated":
        await api.migration.batches.dryRun({ batchId: spec.id });
        break;
      case "dry_run_ready":
      case "failed":
        await api.migration.batches.commit({ batchId: spec.id, allowErrors: false });
        await settle(cx);
        break;
      case "committing":
        await settle(cx);
        break;
      default:
        return batch;
    }
  }
  const last = await api.migration.batches.get({ batchId: spec.id });
  throw new Error(`Migration seed: batch "${spec.name}" is ${last.status}${last.failureReason ? `: ${last.failureReason}` : ""}`);
}

export async function seedMigrationData(cx: MigrationSeedContext): Promise<MigrationSeedOutcome> {
  const { api } = cx;
  const outcome: MigrationSeedOutcome = { skipped: null, batches: 0, accounts: 0, varianceAccepted: 0, varianceOpen: 0 };

  const licensed = await api.entitlements.list();
  const missing = NEEDS.filter((m) => !licensed.includes(m));
  if (missing.length) {
    outcome.skipped = `not licensed: ${missing.join(", ")}`;
    return outcome;
  }

  // The legacy invoices and adjustments use these Tariffs invoice types; the Phase 3 seed has `usage` only.
  const types = await api.tariffs.invoiceTypes.list();
  for (const [code, name, prefix] of [["usage", "Water usage", "INV-"], ["adjustment", "Adjustment", "ADJ-"]] as const) {
    if (!types.some((t) => t.code === code)) await api.tariffs.invoiceTypes.create({ code, name, appliesTo: "account", numbering: { prefix, width: 6, start: 1 } });
  }

  await importBatch(cx, BATCHES.history, sampleFiles(HISTORY_FILES));
  outcome.batches += 1;

  // Q-06: accept one difference with a reason, leave the other for the reviewer.
  const report = await api.migration.reconciliation.report({ batchId: BATCHES.history.id });
  const accepted = report.rows.find((r) => r.legacyId === ACCEPTED);
  if (accepted?.status === "variance" && accepted.difference !== null) {
    await api.migration.reconciliation.accept({ idempotencyKey: "seed-migration-accept-mg-a2", accountId: accepted.accountId, reason: "Dev seed: difference traced to a legacy write-off posted after the export", expectedDifference: accepted.difference.toString() });
  }

  await importBatch(cx, BATCHES.comparison, sampleFiles(COMPARISON_FILES));
  outcome.batches += 1;

  // Q-08: nothing is held for the sample meters (every billable one has its last reading); the scan is safe to repeat.
  await api.migration.baseline.scan();
  await settle(cx);

  const after = await api.migration.reconciliation.report({ batchId: BATCHES.history.id });
  outcome.accounts = after.rows.length;
  outcome.varianceAccepted = after.rows.filter((r) => r.status === "variance_accepted").length;
  outcome.varianceOpen = after.rows.filter((r) => r.legacyId === OPEN && r.status === "variance").length;
  return outcome;
}
