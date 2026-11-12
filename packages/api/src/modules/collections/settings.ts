import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";
import { DEFAULT_RULES, rulesSchema, type CollectionRules } from "./rules";
import { DEFAULT_COMMITMENTS, commitmentsConfigSchema, type CommitmentsConfig } from "./standing";

/** D-01: the staged collection rules of the organization (days overdue, balance, category, action). */
export const rulesSetting = defineSetting<CollectionRules>({
  key: "collections.rules",
  module: "collections",
  label: "Collection stages",
  description: "Stages by days overdue and overdue balance (optionally per category), each with an action: a reminder, a final notice, a place on the disconnection list or a collector task. The daily run is off until enabled.",
  schema: rulesSchema,
  default: DEFAULT_RULES,
});

/** D-02: the kinds of commitment offered and the grace before a missed installment defaults it. */
export const commitmentsSetting = defineSetting<CommitmentsConfig>({
  key: "collections.commitments",
  module: "collections",
  label: "Customer commitments",
  description: "The kinds of payment promise offered (a single promise, installments, others) with their limits, and the grace days before an unpaid installment defaults the commitment.",
  schema: commitmentsConfigSchema,
  default: DEFAULT_COMMITMENTS,
});

export const includeImportedSchema = z.object({ enabled: z.boolean().default(false) });
export type IncludeImportedArrears = z.infer<typeof includeImportedSchema>;

/**
 * Owner decision (Phase 8 hand-over): arrears that come only from imported legacy history trigger no collection
 * rule unless the organization switches this on. When it is off, rules look at native overdue amounts and dates only.
 */
export const includeImportedSetting = defineSetting<IncludeImportedArrears>({
  key: "collections.includeImportedArrears",
  module: "collections",
  label: "Collect imported legacy arrears",
  description: "Off by default: arrears that come only from invoices, balances and adjustments imported from the legacy system do not start collection stages. Turn on once the imported balances have been reconciled and accepted.",
  schema: includeImportedSchema,
  default: { enabled: false },
});
