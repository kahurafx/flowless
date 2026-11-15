import { FINAL_BILL_PENDING_REASONS } from "@flowless/db/schema/billing";
import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/*
 * When a field disconnection's final bill is made (B-12). `immediate` (the default) is the original B-12: the final dial
 * is billed with the disconnection, in one step. `review` leaves the disconnection recorded and the final bill in the
 * "final bill pending" queue for the office to issue at month end. Either way the supply status is never held back.
 */
export const finalBillSchema = z.object({
  timing: z.enum(["immediate", "review"]).default("immediate"),
  /** Tariffs charge item code of the turn-off fee, charged with the final bill (or, when superseded, once on reconnection). Null: no fee. */
  turnOffFeeChargeItemCode: z.string().trim().min(1).max(60).nullable().default(null),
});
export type FinalBillSetting = z.infer<typeof finalBillSchema>;

export const finalBillSetting = defineSetting({
  key: "billing.finalBill",
  module: "billing",
  label: "Final bill timing",
  description: "Whether a field disconnection's final bill is issued at once or left in the pending queue for review (B-12).",
  schema: finalBillSchema,
  default: finalBillSchema.parse({}),
});

export type PendingReason = (typeof FINAL_BILL_PENDING_REASONS)[number];

/** Pure: how a field disconnection is billed. The atomic path may still be blocked later by the reading or the bill. */
export function decideFinalBill(input: { timing: FinalBillSetting["timing"]; hasDial: boolean }): { mode: "atomic" } | { mode: "pending"; reason: PendingReason } {
  if (input.timing === "review") return { mode: "pending", reason: "review_mode" };
  if (!input.hasDial) return { mode: "pending", reason: "no_dial" };
  return { mode: "atomic" };
}
