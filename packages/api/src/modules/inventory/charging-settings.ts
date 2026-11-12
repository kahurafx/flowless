import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/**
 * I-05: charging the customer for material consumed on a job is the organization's choice, per item and
 * overall. `enabled` is the master switch and is OFF by default (not every material is billed); an item
 * is charged only when it is also `billable`. `invoiceTypeCode` is the Tariffs invoice type the charge is
 * numbered under (default `materials`, seeded with the Tariffs defaults). `ownerUserId` answers a failed
 * charge (else the item's owner, else the person who recorded the consumption).
 */
export const materialChargingSchema = z.object({
  enabled: z.boolean().default(false),
  invoiceTypeCode: z.string().trim().min(1).max(40).default("materials"),
  ownerUserId: z.uuid().nullable().default(null),
});
export type MaterialChargingSetting = z.infer<typeof materialChargingSchema>;

export const materialChargingSetting = defineSetting<MaterialChargingSetting>({
  key: "inventory.materialCharging",
  module: "inventory",
  label: "Charging customers for materials",
  description: "When on, a billable item consumed on a job for a customer account is charged to that account through Billing. Off by default.",
  schema: materialChargingSchema,
  default: materialChargingSchema.parse({}),
});
