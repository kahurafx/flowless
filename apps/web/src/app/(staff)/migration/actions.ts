"use server";

import { IMPORT_TIERS, isImportEntity } from "@flowless/shared-types";
import { runAction } from "@/data/run-action";
import { getSession } from "@/data/session";
import { cleanMapping, mimeOf, parseSignedAmount, parseTolerance } from "@/lib/migration-view";

/*
 * Server actions for the Migration screens. Every change goes through the procedure, which checks licence,
 * permission (run, rollback, accept_variance) and the whole-organization scope; a refusal comes back as the
 * dialog's message. Steps that can be retried are idempotent in the API (a batch id minted in the browser,
 * an idempotency key per variance dialog).
 */

export async function createBatchAction(input: { id: string; name: string; tier: string }) {
  const tier = IMPORT_TIERS.find((t) => t === input.tier);
  if (!tier) return { error: "Choose a tier" } as const;
  if (!input.name.trim()) return { error: "Give the batch a name" } as const;
  return runAction((api) => api.migration.batches.create({ id: input.id, name: input.name.trim(), tier }).then((r) => ({ id: r.id })));
}

/* ---------- files: announce, PUT, confirm (the batch id is the file subject) ---------- */

export async function announceImportFileAction(input: { fileId: string; batchId: string; fileName: string; sizeBytes: number }) {
  const mimeType = mimeOf(input.fileName);
  if (!mimeType) return { error: `${input.fileName}: only .csv, .xlsx and .zip files can be imported` } as const;
  return runAction((api) => api.files.announce({ id: input.fileId, subjectKind: "import_batch", subjectId: input.batchId, fileName: input.fileName, mimeType, sizeBytes: input.sizeBytes }), { refresh: false });
}
export const confirmImportFileAction = async (id: string) => runAction((api) => api.files.confirm({ id }), { refresh: false });
export const removeImportFileAction = async (id: string) => runAction((api) => api.files.remove({ id }).then(() => null));

/** Stage: read the uploaded files in the worker. `entities` overrides the guess for files whose name does not say. */
export async function stageBatchAction(input: { batchId: string; entities: Record<string, string> }) {
  const entities = Object.fromEntries(Object.entries(input.entities).filter(([, e]) => isImportEntity(e)));
  return runAction((api) => api.migration.batches.stage({ batchId: input.batchId, ...(Object.keys(entities).length ? { entities } : {}) }).then(() => null));
}

export async function setMappingAction(input: { batchId: string; entity: string; mapping: Record<string, string> }) {
  return runAction((api) => api.migration.batches.setMapping({ batchId: input.batchId, entity: input.entity, mapping: cleanMapping(input.mapping) }).then((r) => ({ changed: r.changed })));
}

export const validateBatchAction = async (batchId: string) => runAction((api) => api.migration.batches.validate({ batchId }).then(() => null));
export const dryRunAction = async (batchId: string) => runAction((api) => api.migration.batches.dryRun({ batchId }).then(() => null));

/** Commit (and resume after a failure: the same call carries on from the chunks already done). */
export async function commitBatchAction(input: { batchId: string; allowErrors: boolean }) {
  return runAction((api) => api.migration.batches.commit({ batchId: input.batchId, allowErrors: input.allowErrors }).then(() => null));
}

export async function rollbackBatchAction(input: { batchId: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.migration.batches.rollback({ batchId: input.batchId, reason: input.reason.trim() }).then(() => null));
}

export const errorReportAction = async (batchId: string) => runAction((api) => api.migration.errors.report({ batchId }).then((r) => ({ fileName: r.fileName, csv: r.csv, rows: r.count })), { refresh: false });
export const templateAction = async (entity: string) => runAction((api) => api.migration.templates.download({ entity }).then((r) => ({ fileName: r.fileName, csv: r.csv, rows: 0 })), { refresh: false });

/* ---------- reconciliation (Q-06) ---------- */

export async function acceptVarianceAction(input: { key: string; accountId: string; reason: string; expectedText: string }) {
  if (input.reason.trim().length < 5) return { error: "Say why, in at least a few words" } as const;
  const { organization } = await getSession();
  const expected = parseSignedAmount(input.expectedText, organization.settings.currency);
  if (expected === null) return { error: "Enter the difference you reviewed as money, like -50.00" } as const;
  return runAction((api) => api.migration.reconciliation.accept({ idempotencyKey: input.key, accountId: input.accountId, reason: input.reason.trim(), expectedDifference: expected.toString() }).then(() => null));
}

export async function reverseVarianceAction(input: { varianceId: string; reason: string }) {
  if (input.reason.trim().length < 5) return { error: "Say why, in at least a few words" } as const;
  return runAction((api) => api.migration.reconciliation.reverse({ varianceId: input.varianceId, reason: input.reason.trim() }).then(() => null));
}

/** Sign off in groups of up to 1000 accounts, the API's limit per call. */
export async function signOffAction(input: { accountIds: string[]; batchId?: string }) {
  if (input.accountIds.length === 0) return { error: "No account is ready to sign off" } as const;
  return runAction(async (api) => {
    let signedOff = 0;
    for (let i = 0; i < input.accountIds.length; i += 1000) {
      const r = await api.migration.reconciliation.signOff({ accountIds: input.accountIds.slice(i, i + 1000), ...(input.batchId ? { batchId: input.batchId } : {}) });
      signedOff += r.signedOff;
    }
    return { signedOff };
  });
}

export const readinessCsvAction = async (batchId: string) =>
  runAction((api) => api.migration.reconciliation.readiness(batchId ? { batchId } : {}).then((r) => ({ fileName: r.fileName, csv: r.csv, rows: r.summary.accounts })), { refresh: false });

/* ---------- NO_BASELINE, parallel run ---------- */

export const scanBaselineAction = async () => runAction((api) => api.migration.baseline.scan().then((r) => ({ held: r.held.length, raised: r.held.filter((h) => h.newlyRaised).length, resolved: r.resolved, metering: r.metering })));

export const parallelRunCsvAction = async (input: { period: string; batchId?: string }) =>
  runAction((api) => api.migration.parallelRun.csv({ period: input.period, ...(input.batchId ? { batchId: input.batchId } : {}) }).then((r) => ({ fileName: r.fileName, csv: r.csv, rows: 0 })), { refresh: false });

export async function saveToleranceAction(input: { expectedVersion: number; toleranceMinor: string; toleranceBp: string; roundingMinor: string; reason: string }) {
  const parsed = parseTolerance(input);
  if (typeof parsed === "string") return { error: parsed } as const;
  return runAction((api) => api.config.set({ key: "migration.parallel_run", value: parsed, expectedVersion: input.expectedVersion, ...(input.reason.trim() ? { reason: input.reason.trim() } : {}) }).then(() => null));
}
