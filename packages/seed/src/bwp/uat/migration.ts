// Migration (U-1300 to U-1308, Q-05 to Q-07): a made-up legacy batch with one variance accepted and one open, a
// parallel-run comparison against three imported accounts (one figure deliberately off), and files for the
// tester to run. The imported customers are only read.
import { mkdirSync, writeFileSync } from "node:fs";
import { importBatch } from "../../seed-migration";
import { fromMinor } from "../balances";
import { unitsUsed } from "../history-plan";
import { scenarioId } from "../scenarios-plan";
import { octoberBill } from "./billing";
import { comparisonFile, legacyFiles, type ComparisonRow } from "./migration-files";
import type { Uat } from "./shared";

export const DEMO_BATCH = { id: scenarioId("migration:demo"), name: "UAT: legacy sample with differences", tier: "B" as const };
export const COMPARISON_BATCH = { id: scenarioId("migration:comparison"), name: "UAT: parallel run, October 2026", tier: "A" as const };
const TESTER_DIR = new URL("../../../data/bwp/uat-migration/", import.meta.url);

export async function seedMigrationDemo(uat: Uat): Promise<void> {
  const { ctx, picks, sheet, history } = uat;
  const { api } = ctx;
  const cx = { api, session: ctx.session, organizationId: ctx.organizationId, db: ctx.db, drain: ctx.drain };
  const bytes = (files: readonly { name: string; text: string }[]) => files.map((f) => ({ name: f.name, bytes: Buffer.from(f.text) }));
  const committed = async (batchId: string) => (await api.migration.batches.list()).some((b) => b.id === batchId && b.status === "committed");

  const demo = [
    { suffix: "1", opening: "1000.00", closing: "1000.00" },
    { suffix: "2", opening: "800.00", closing: "850.00" },
    { suffix: "3", opening: "600.00", closing: "575.00" },
  ];
  if (!(await committed(DEMO_BATCH.id))) await importBatch(cx, DEMO_BATCH, bytes(legacyFiles("DEMO", demo)));
  const report = await api.migration.reconciliation.report({ batchId: DEMO_BATCH.id });
  const accepted = report.rows.find((r) => r.legacyId === "DEMO-A-2");
  if (accepted?.status === "variance" && accepted.difference !== null) {
    await (await ctx.as("wangeci")).migration.reconciliation.accept({ idempotencyKey: "bwp-uat-accept-demo-2", accountId: accepted.accountId, reason: "A legacy penalty was posted after the export", expectedDifference: accepted.difference.toString() });
  }

  const compared = [...picks.migration.agrees, picks.migration.differs];
  if (!(await committed(COMPARISON_BATCH.id))) {
    const rows: ComparisonRow[] = [];
    for (const number of compared) {
      const account = await uat.account(number);
      const bill = await octoberBill(uat, account.id);
      const statement = (await api.billing.statement({ accountId: account.id, limit: 1000 })).items;
      const { balance } = await api.billing.balance({ accountId: account.id, asOf: "2026-10-31" });
      rows.push({
        account: number,
        period: "2026-10",
        units: unitsUsed(history.read.get(number)!, "2026-10"),
        // The last account's legacy bill is KES 100 higher than the one Flowless issued.
        billed: fromMinor(bill.total + (number === picks.migration.differs ? 10_000n : 0n)),
        closing: fromMinor(balance),
        invoices: 1,
        payments: statement.filter((r) => r.entryType === "payment" && r.effectiveOn.startsWith("2026-10")).length,
        readings: 1,
      });
    }
    await importBatch(cx, COMPARISON_BATCH, bytes([comparisonFile("CMP", rows)]));
  }

  // For the tester: a set with bad rows, the same set fixed, and a comparison file of their own.
  mkdirSync(new URL("bad/", TESTER_DIR), { recursive: true });
  mkdirSync(new URL("good/", TESTER_DIR), { recursive: true });
  const tester = [
    { suffix: "1", opening: "500.00", closing: "500.00" },
    { suffix: "2", opening: "250.00", closing: "250.00" },
  ];
  for (const file of legacyFiles("TEST", tester)) writeFileSync(new URL(`good/${file.name}`, TESTER_DIR), file.text);
  for (const file of legacyFiles("TEST", [tester[0]!, { suffix: "2", opening: "two hundred", closing: "250.00" }])) writeFileSync(new URL(`bad/${file.name}`, TESTER_DIR), file.text);

  sheet.add(["U-1301", "U-1302", "U-1303", "U-1304", "U-1308"], "wangeci (rollback: mumbi@bwp.test)", "Tier B batch from packages/seed/data/bwp/uat-migration/bad, then good (legacy prefix TEST)");
  sheet.add("U-1305", "wangeci", `Batch "${DEMO_BATCH.name}": DEMO-1 reconciled, DEMO-2 difference accepted, DEMO-3 open (25.00)`);
  sheet.add("U-1306", "wangeci", `NO_BASELINE accounts: ${uat.source.plan.noBaselineAccounts.join(", ")}`);
  sheet.add("U-1307", "wangeci", `Parallel run, period 2026-10: accounts ${picks.migration.agrees.join(", ")} as billed; ${picks.migration.differs} with a legacy bill 100.00 higher`);
  sheet.add("U-1602", "wangeci", "A broken import file: packages/seed/data/bwp/uat-migration/bad/opening_balances.csv");
}
