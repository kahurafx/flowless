/*
 * Step 3 of the BWP seed: tariffs, then the sampled customers of the legacy balances report loaded through the
 * migration pipeline (Q-01 to Q-04), in process, so legacy account numbers and states are kept. Import events are
 * replay-only: nothing sends or queues a message. The batch has a fixed id and is left alone once committed.
 */
import { DEFAULT_CATEGORIES } from "@flowless/shared-types";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seedTariffs } from "../seed-accounts";
import { importBatch } from "../seed-migration";
import { fromMinor, parseBalances, repairNumbers, type Change } from "./balances";
import type { BwpContext } from "./context";
import { buildPlan, importFiles, toCsv, totalsByRoute, type Plan } from "./plan";

/** Gitignored: the real balances file and the report about it live here. */
const DATA_DIR = fileURLToPath(new URL("../../data/bwp/", import.meta.url));
const BATCH = { id: "5eedb300-0000-4000-8000-000000000001", name: "BWP legacy balances at 31 July 2026", tier: "A" as const };
/**
 * Dated before August 2026, so August bills use the first versions; U-405 expects the second from October. BWP's
 * fixed charge is the standing charge alone, with no meter rent (owner decision; U-404, U-405).
 */
const TARIFFS = { since: "2026-01-01", change: "2026-10-01", meterRent: false };
const CATEGORY_CODES = ["domestic", "institution", "kiosk"] as const;

export interface BwpSource {
  plan: Plan;
  changes: Change[];
}

/** Reads and plans the balances file. Done before anything is written, so a missing or odd file stops the seed early. */
export function readBwpSource(): BwpSource {
  const path = process.env.BWP_DATA_FILE ? resolve(process.env.BWP_DATA_FILE) : resolve(DATA_DIR, "balances.csv");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`BWP balances file not readable at ${path}. Put the account balances CSV at packages/seed/data/bwp/balances.csv (gitignored; real personal data, never commit it) or set BWP_DATA_FILE to its absolute path.`, { cause: error });
  }
  const { rows, changes } = repairNumbers(parseBalances(text));
  return { plan: buildPlan(rows), changes };
}

function writeChangeReport(changes: readonly Change[]) {
  mkdirSync(DATA_DIR, { recursive: true });
  const path = resolve(DATA_DIR, "change-report.csv");
  writeFileSync(path, toCsv(["route", "raw_account", "repaired_account", "action"], changes.map((c) => [c.route, c.raw, c.repaired, c.action])));
  return path;
}

export async function seedBwpCustomers(ctx: BwpContext, { plan, changes }: BwpSource) {
  const reportPath = writeChangeReport(changes);

  const batches = await ctx.api.migration.batches.list();
  const status = batches.find((b) => b.id === BATCH.id)?.status;
  if (status === "rolled_back") throw new Error(`The BWP import batch was rolled back. Seed a fresh database to import the customers again.`);
  if (status !== "committed") {
    // The import loader creates a category or adopts a retired one, never an active one. Retiring the licence
    // defaults lets the batch adopt them, so accounts point at the usual categories. Not once a commit has begun.
    if (!status || ["uploading", "staged", "validated", "dry_run_ready"].includes(status)) {
      for (const c of await ctx.api.tariffs.categories.list({ includeInactive: false })) {
        if ((CATEGORY_CODES as readonly string[]).includes(c.code)) await ctx.api.tariffs.categories.deactivate({ id: c.id });
      }
    }
    const names = Object.fromEntries(CATEGORY_CODES.map((code) => [code, DEFAULT_CATEGORIES.find((c) => c.code === code)!.name])) as Record<(typeof CATEGORY_CODES)[number], string>;
    const files = importFiles(plan, names).map((f) => ({ name: f.name, bytes: Buffer.from(f.text, "utf8") }));
    const batch = await importBatch({ api: ctx.api, session: ctx.session, organizationId: ctx.organizationId, db: ctx.db, drain: ctx.drain }, BATCH, files);
    if (batch.status !== "committed") throw new Error(`BWP import batch is ${batch.status}`);
  }

  await seedTariffs(ctx.api, TARIFFS);
  // Q-08: the accounts left without a baseline become NO_BASELINE exceptions. Only after the import, so a later
  // run (when readings have been recorded) changes nothing.
  if (status !== "committed") await ctx.api.migration.baseline.scan();
  await ctx.drain();

  const balances = await checkBalances(ctx, plan);
  return { reportPath, changes: changes.length, accounts: plan.accounts.length, balances };
}

/** Q-06: what was imported, per route, equals the sum of the selected rows of the file. */
async function checkBalances(ctx: BwpContext, plan: Plan) {
  const route = new Map(plan.accounts.map((a) => [a.number, a.route]));
  const { rows } = await ctx.api.migration.reconciliation.report({ batchId: BATCH.id });
  if (rows.length !== plan.accounts.length) throw new Error(`BWP import: ${rows.length} accounts imported, ${plan.accounts.length} selected. Is this the file the batch was made from?`);
  const imported = totalsByRoute(
    rows.map((r) => {
      const name = r.legacyId ? route.get(r.legacyId) : undefined;
      if (!name) throw new Error("BWP import: an imported account is not among the selected rows. Is this the file the batch was made from?");
      return { route: name, minor: r.opening };
    }),
  );
  const expected = totalsByRoute(plan.accounts.map((a) => ({ route: a.route, minor: a.openingMinor })));
  for (const [name, sum] of expected) {
    if (imported.get(name) !== sum) throw new Error(`BWP import: opening balances on route ${name} are ${fromMinor(imported.get(name) ?? 0n)}, the file's selected rows add up to ${fromMinor(sum)}`);
  }
  return expected;
}
