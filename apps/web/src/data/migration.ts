import { notFound } from "next/navigation";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { periodOf, reconStatusOf } from "@/lib/migration-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Migration licensed and `migration:read`; acting needs `:run`, `:rollback` or `:accept_variance`, which the buttons check and the procedures enforce. */
export const requireMigration = () => requireModule("migration", "migration:read");

type MigrationSession = Awaited<ReturnType<typeof requireMigration>>;
const holds = (session: MigrationSession, p: string) => session.access.permissions.some((x) => x === p);

function frame(session: MigrationSession) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    currency: session.organization.settings.currency,
    can: {
      run: holds(session, "migration:run"),
      rollback: holds(session, "migration:rollback"),
      acceptVariance: holds(session, "migration:accept_variance"),
      settings: holds(session, "settings:manage"),
      exceptions: holds(session, "exceptions:read"),
    },
  };
}

/** Q-02: the batches, newest first. */
export async function listImportBatches() {
  await connection();
  const session = await requireMigration();
  const { api } = await getApi();
  return { batches: await api.migration.batches.list({ limit: 100 }), ...frame(session) };
}

/** One batch with its files, counts, mapping, templates (for the mapping editor), uploaded files and the first errors. */
export async function getImportBatch(batchId: string) {
  await connection();
  const session = await requireMigration();
  if (!UUID.test(batchId)) notFound();
  const { api } = await getApi();
  const batch = await orNull(api.migration.batches.get({ batchId }));
  if (!batch) notFound();
  const [templates, uploaded, errors, people] = await Promise.all([
    api.migration.templates.list(),
    batch.status === "uploading" ? api.files.list({ subjectKind: "import_batch", subjectId: batchId }) : Promise.resolve([]),
    batch.errorCount > 0 ? api.migration.errors.list({ batchId, limit: 100 }) : Promise.resolve([]),
    listPeople(),
  ]);
  return {
    batch,
    templates,
    uploaded: uploaded.map((f) => ({ id: f.id, fileName: f.fileName, sizeBytes: f.sizeBytes })),
    errors,
    createdBy: nameOf(people, batch.createdByUserId),
    ...frame(session),
  };
}
export type ImportBatchPage = Awaited<ReturnType<typeof getImportBatch>>;

/** Q-01: the columns of every entity that can be imported now. */
export async function listImportTemplates() {
  await connection();
  const session = await requireMigration();
  const { api } = await getApi();
  return { templates: await api.migration.templates.list(), ...frame(session) };
}

/** Q-06: per-account reconciliation for all imported accounts or one batch, with the readiness counts. */
export async function getReconciliation(params: { batchId?: string | undefined; status?: string | undefined }) {
  await connection();
  const session = await requireMigration();
  const { api } = await getApi();
  const batchId = params.batchId && UUID.test(params.batchId) ? params.batchId : undefined;
  const scope = batchId ? { batchId } : {};
  const [batches, report, ready, people] = await Promise.all([api.migration.batches.list({ limit: 100 }), api.migration.reconciliation.report(scope), api.migration.reconciliation.readiness(scope), listPeople()]);
  const status = reconStatusOf(params.status);
  const counts = { reconciled: 0, variance_accepted: 0, variance: 0, missing_data: 0 };
  for (const r of report.rows) counts[r.status] += 1;
  const rows = status ? report.rows.filter((r) => r.status === status) : report.rows;
  return {
    batches: batches.filter((b) => b.status === "committed" || b.status === "failed" || b.status === "committing"),
    batchId,
    status,
    billingLicensed: report.billingLicensed,
    rows,
    counts,
    readiness: ready.summary,
    people: Object.fromEntries(people.map((p) => [p.id, p.name])),
    signable: report.rows.filter((r) => !r.signedOff && (r.status === "reconciled" || r.status === "variance_accepted")).map((r) => r.accountId),
    ...frame(session),
  };
}
export type ReconciliationPage = Awaited<ReturnType<typeof getReconciliation>>;

/** Q-08: the NO_BASELINE holds that are open. Needs `exceptions:read` to list them; the scan itself needs `migration:run`. */
export async function getBaselineHolds() {
  await connection();
  const session = await requireMigration();
  const f = frame(session);
  const { api } = await getApi();
  const [rows, people] = await Promise.all([f.can.exceptions ? api.exceptions.list({ view: "active", type: "NO_BASELINE", limit: 500 }) : Promise.resolve(null), listPeople()]);
  return { holds: rows === null ? null : rows.map((e) => ({ id: e.id, title: e.title, detail: e.detail, accountId: e.subjectRef, raisedAt: e.raisedAt, status: e.status, owner: nameOf(people, e.ownerUserId) })), asOf: new Date(), ...f };
}

/** Q-10: the parallel-run report for a period, the tolerance setting (for `settings:manage`) and, apart, the replay. */
export async function getParallelRun(params: { period?: string | undefined; batchId?: string | undefined }) {
  await connection();
  const session = await requireMigration();
  const f = frame(session);
  const { api } = await getApi();
  const periods = await api.migration.parallelRun.periods();
  const period = periodOf(params.period) ?? periods[0]?.period;
  const batchId = params.batchId && UUID.test(params.batchId) ? params.batchId : undefined;
  const [report, settings] = await Promise.all([
    period ? api.migration.parallelRun.report({ period, ...(batchId ? { batchId } : {}) }) : Promise.resolve(null),
    f.can.settings ? api.config.list().then((l) => l.find((s) => s.key === "migration.parallel_run") ?? null) : Promise.resolve(null),
  ]);
  return {
    periods,
    period,
    report,
    tolerance: settings ? { version: settings.latestVersion, value: settings.value as { toleranceMinor: string; toleranceBp: number; roundingMinor: string } } : null,
    ...f,
  };
}
export type ParallelRunPage = Awaited<ReturnType<typeof getParallelRun>>;

/** NF-61: imported invoices priced again by the engine; only the ones that differ or cannot be replayed are listed. */
export async function getReplay() {
  await connection();
  const session = await requireMigration();
  const { api } = await getApi();
  const report = await api.migration.replay.verify({ onlyDifferences: true, limit: 200 });
  return { report, ...frame(session) };
}
