/*
 * The UAT scenario data: what docs/uat.md needs, on the accounts of `scenarios-plan.ts`, written through
 * the API as the staff who would do it. Order matters: messages first (so later notices go to the fake provider),
 * then payments, which the later areas build on. Writes the tester's cheat sheet.
 */
import { writeFileSync } from "node:fs";
import type { BwpContext } from "../context";
import type { BwpSource } from "../customers";
import { buildHistoryPlan } from "../history-plan";
import { pickScenarios } from "../scenarios-plan";
import { seedDataQuality } from "./data-quality";
import { seedField } from "./field";
import { holdOneMessage, reportDeliveries, seedMessaging } from "./messaging";
import { seedBilling } from "./billing";
import { seedCollections } from "./collections";
import { seedMigrationDemo } from "./migration";
import { seedBranches } from "./branches";
import { seedNetwork } from "./network";
import { seedNrw } from "./nrw";
import { seedPayments } from "./payments";
import { seedPortal } from "./portal";
import { uatContext, type Uat } from "./shared";
import { createSheet, renderSheet } from "./sheet";
import { seedTester } from "./tester";

const SHEET = new URL("../../../data/bwp/uat-records.md", import.meta.url);

const AREAS: readonly (readonly [string, (uat: Uat) => Promise<void>])[] = [
  ["data quality", seedDataQuality],
  ["messages", seedMessaging],
  ["payments", seedPayments],
  ["billing", seedBilling],
  ["collections", seedCollections],
  ["field work", seedField],
  ["portal", seedPortal],
  ["migration", seedMigrationDemo],
  ["map and network", seedNetwork],
  ["map branches", seedBranches],
  // After everything that changes accounts, meters, bills or cases: a balance is computed from them once.
  ["water balance", seedNrw],
  ["exception owners and tester records", seedTester],
];

/** Stops before anything is written when the scenarios could not be completed. */
export function assertUatPrerequisites(): void {
  if (!process.env.COMMUNICATIONS_CREDENTIALS_KEY) throw new Error("The BWP UAT data needs COMMUNICATIONS_CREDENTIALS_KEY (see .env.example)");
}

/** Seeds the scenarios and returns the lines to print: no name and no phone. */
export async function seedBwpUat(ctx: BwpContext, source: BwpSource): Promise<string[]> {
  const started = Date.now();
  const history = buildHistoryPlan(source.plan);
  const sheet = createSheet();
  const uat = uatContext(ctx, source, history, pickScenarios(source.plan, history), sheet);
  for (const [name, seed] of AREAS) {
    await seed(uat);
    console.log("  UAT data: %s done (%ds)", name, Math.round((Date.now() - started) / 1000));
  }
  // Last: report what was sent meanwhile as delivered, then hold one message (nothing may run jobs after it).
  await reportDeliveries(uat);
  await holdOneMessage(uat);
  writeFileSync(SHEET, renderSheet(sheet.rows()));
  return [`UAT scenario data ready. Which record serves which UAT id: ${SHEET.pathname}`];
}
