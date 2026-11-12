import { DISPUTE_OUTCOMES, REBATE_KINDS, type DisputeOutcome } from "@flowless/shared-types";
import { z } from "zod";
import { defineApproval } from "../../kernel/approval-store";
import { defineSetting } from "../../kernel/config-store";

/*
 * The rebate policy of a dispute (D-04), pure. A rebate is an amount, or a percent (basis points, 10000 = all) of a
 * named basis: a bill, or one line of it. The outcome says what is allowed: `rejected` gives nothing, `upheld` the
 * stated rebate (the whole basis when none is stated), `partly` a stated rebate that is more than nothing and less
 * than the whole basis. Caps in the setting are refused, never silently applied, so the person deciding sees them.
 */

export const disputesSchema = z.object({
  rebate: z
    .object({
      /** Tariffs invoice type code the credit note is numbered under; null follows the bill it corrects. */
      invoiceTypeCode: z.string().trim().min(1).max(60).nullable().default(null),
      /** The most one rebate may be, as basis points of its basis (10000 = the whole basis). */
      maxPercentBp: z.number().int().min(1).max(10000).default(10000),
      /** The most one rebate may be, minor units as digits; null = no cap. */
      maxAmount: z.string().regex(/^\d+$/).nullable().default(null),
    })
    .default({ invoiceTypeCode: null, maxPercentBp: 10000, maxAmount: null }),
});
export type DisputesPolicy = z.infer<typeof disputesSchema>;

export const disputesSetting = defineSetting<DisputesPolicy>({
  key: "collections.disputes",
  module: "collections",
  label: "Disputes and rebates",
  description: "The caps on a rebate (a share of the bill or line, and an absolute amount) and the invoice type its credit note is numbered under. Approval levels are the policy approvals.collections.dispute_rebate.",
  schema: disputesSchema,
  default: disputesSchema.parse({}),
});

export const DISPUTE_REBATE_KIND = "collections.dispute_rebate";

/**
 * Approving a dispute rebate (D-04, K-05). Default: two levels, the accountant (`billing:approve`) and then the manager
 * (`collections:approve_rebate`); a person decides one level only and never their own request. The organization edits
 * levels, thresholds and SLA in `approvals.collections.dispute_rebate`. Note: the default accountant role also holds
 * `collections:approve_rebate`, so two different accountants satisfy both levels until the organization narrows it.
 */
export const disputeRebateApproval = defineApproval({
  key: DISPUTE_REBATE_KIND,
  module: "collections",
  label: "Dispute rebate",
  description: "Approval to credit a customer's account with a rebate that settles a dispute.",
  reasonCodes: [
    { code: "BILLING_ERROR", label: "Billing error" },
    { code: "METER_FAULT", label: "Faulty meter" },
    { code: "LEAK_ALLOWANCE", label: "Leak allowance" },
    { code: "SERVICE_FAILURE", label: "Service failure" },
    { code: "GOODWILL", label: "Goodwill" },
    { code: "OTHER", label: "Other (explain in the note)" },
  ],
  policy: {
    levels: [
      { label: "Accountant", permission: "billing:approve" },
      { label: "Manager", permission: "collections:approve_rebate" },
    ],
    slaHours: 48,
  },
});

export const rebateRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(REBATE_KINDS[0]), amount: z.bigint().positive() }),
  z.object({ kind: z.literal(REBATE_KINDS[1]), bp: z.number().int().min(1).max(10000) }),
]);
export type RebateRequest = z.infer<typeof rebateRequestSchema>;

export type RebateResult = { ok: true; amount: bigint } | { ok: false; problem: string };

/** Half up, once. */
export const percentOf = (basis: bigint, bp: number): bigint => (basis * BigInt(bp) + 5000n) / 10000n;

export function computeRebate(input: { outcome: DisputeOutcome; basis: bigint; request?: RebateRequest | undefined; policy: DisputesPolicy }): RebateResult {
  const { outcome, basis, request, policy } = input;
  if (!(DISPUTE_OUTCOMES as readonly string[]).includes(outcome)) return { ok: false, problem: "Unknown outcome" };
  if (outcome === "rejected") return request ? { ok: false, problem: "A rejected dispute gives no rebate" } : { ok: true, amount: 0n };
  if (basis <= 0n) return { ok: false, problem: "There is nothing on the basis to rebate" };
  if (outcome === "partly" && !request) return { ok: false, problem: "Say how much a partly upheld dispute rebates" };
  const amount = !request ? basis : request.kind === "amount" ? request.amount : percentOf(basis, request.bp);
  if (amount <= 0n) return { ok: false, problem: "The rebate works out to nothing" };
  if (amount > basis) return { ok: false, problem: "The rebate is more than the bill or line it is taken from" };
  if (outcome === "partly" && amount >= basis) return { ok: false, problem: "A partly upheld dispute rebates less than the whole; use upheld" };
  if (amount * 10000n > basis * BigInt(policy.rebate.maxPercentBp)) return { ok: false, problem: `A rebate may be at most ${policy.rebate.maxPercentBp / 100}% of the bill or line` };
  if (policy.rebate.maxAmount !== null && amount > BigInt(policy.rebate.maxAmount)) return { ok: false, problem: `A rebate may be at most ${policy.rebate.maxAmount} in minor units` };
  return { ok: true, amount };
}
