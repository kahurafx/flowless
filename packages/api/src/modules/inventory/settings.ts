import { VALUATION_METHODS } from "@flowless/shared-types";
import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/**
 * I-01: how stock is valued, per organization (NF-32). Weighted average is the only method built;
 * FIFO needs cost layers per receipt and is deferred. The enum grows by adding a value, and a stored
 * version stays readable.
 */
export const valuationSettingSchema = z.object({
  method: z.enum(VALUATION_METHODS).default("weighted_average"),
});
export type ValuationSetting = z.infer<typeof valuationSettingSchema>;

export const valuationSetting = defineSetting<ValuationSetting>({
  key: "inventory.valuation",
  module: "inventory",
  label: "Stock valuation",
  description: "How the cost of stock leaving a store or a holder is worked out. Weighted average today; FIFO is not built.",
  schema: valuationSettingSchema,
  default: valuationSettingSchema.parse({}),
});
