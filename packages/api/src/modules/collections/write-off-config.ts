import { DEFAULT_AGEING_UPPER_DAYS, WRITE_OFF_KINDS } from "@flowless/shared-types";
import { z } from "zod";
import { defineApproval } from "../../kernel/approval-store";
import { defineSetting } from "../../kernel/config-store";
import { ageingSchema, type AgeingConfig } from "./ageing";

/*
 * Configuration of write-offs and penalty waivers (D-05) and of debtor ageing (D-06). Reason codes are per
 * organization, each saying which kinds of request it serves and its own hard limit; WHO approves, at which amounts,
 * is the K-05 policy of the request kind (`approvals.collections.write_off`, `approvals.collections.penalty_waiver`):
 * levels are per kind and amount, not per reason code (decision recorded in the module notes).
 */

export const WRITE_OFF_KIND = "collections.write_off";
export const PENALTY_WAIVER_KIND = "collections.penalty_waiver";

const reasonSchema = z.object({
  code: z.string().regex(/^[A-Z0-9_]{2,32}$/, "Reason codes are 2-32 capital letters, digits or _"),
  label: z.string().trim().min(1).max(80),
  /** Which requests the reason can be used for. */
  kinds: z.array(z.enum(WRITE_OFF_KINDS)).min(1),
  /** A request above this (minor units, digits) is refused outright, whatever the approvers would say. */
  maxAmount: z.string().regex(/^\d+$/).optional(),
  active: z.boolean().default(true),
});
export type WriteOffReason = z.infer<typeof reasonSchema>;

export const writeOffConfigSchema = z.object({
  reasons: z.array(reasonSchema).max(50).default([]),
  /** Tariffs invoice type code for the credit note that cites no document (an imported balance); else the account's newest document's type. */
  invoiceTypeCode: z.string().trim().min(1).max(40).optional(),
});
export type WriteOffConfig = z.infer<typeof writeOffConfigSchema>;

export const DEFAULT_WRITE_OFF_CONFIG: WriteOffConfig = {
  reasons: [
    { code: "UNCOLLECTABLE", label: "Uncollectable", kinds: ["write_off"], active: true },
    { code: "ABSCONDED", label: "Customer absconded", kinds: ["write_off"], active: true },
    { code: "DECEASED", label: "Customer deceased", kinds: ["write_off"], active: true },
    { code: "DISPUTE_SETTLED", label: "Dispute settled", kinds: ["write_off", "penalty_waiver"], active: true },
    { code: "HARDSHIP", label: "Hardship", kinds: ["penalty_waiver"], active: true },
    { code: "UTILITY_ERROR", label: "Utility error caused the penalty", kinds: ["penalty_waiver"], active: true },
    { code: "OTHER", label: "Other (explain in the note)", kinds: ["write_off", "penalty_waiver"], active: true },
  ],
};

export const writeOffSetting = defineSetting<WriteOffConfig>({
  key: "collections.writeOff",
  module: "collections",
  label: "Write-off and penalty waiver reasons",
  description: "The reason codes a write-off or penalty waiver request can carry, which kind each serves and an optional hard limit. Approval levels and amount thresholds are set in the approval policies for the two request kinds.",
  schema: writeOffConfigSchema,
  default: DEFAULT_WRITE_OFF_CONFIG,
});

export const ageingSetting = defineSetting<AgeingConfig>({
  key: "collections.ageing",
  module: "collections",
  label: "Debtor ageing buckets",
  description: "Upper limits, in days past due, of the ageing buckets. The default 0, 30, 60, 90 gives current, 1-30, 31-60, 61-90 and 90+.",
  schema: ageingSchema,
  default: { upperDays: [...DEFAULT_AGEING_UPPER_DAYS] },
});

// `reasonCodes: []`: the reason is validated against the setting above, not the kernel's per-kind list.
export const writeOffApproval = defineApproval({
  key: WRITE_OFF_KIND,
  module: "collections",
  label: "Write off a balance",
  description: "Approval to write off (part of) an account's balance as a loss. Posts a write-off credit to Billing once approved.",
  reasonCodes: [],
  policy: {
    levels: [
      { label: "Accountant", permission: "billing:approve" },
      { label: "Manager", permission: "collections:write_off", minAmount: "5000000" },
    ],
    slaHours: 48,
  },
});

export const penaltyWaiverApproval = defineApproval({
  key: PENALTY_WAIVER_KIND,
  module: "collections",
  label: "Waive penalty charges",
  description: "Approval to waive penalty charges on an account. Posts a credit against the penalties to Billing once approved; other charges are never touched.",
  reasonCodes: [],
  policy: {
    levels: [
      { label: "Accountant", permission: "billing:approve" },
      { label: "Manager", permission: "collections:write_off", minAmount: "1000000" },
    ],
    slaHours: 48,
  },
});
