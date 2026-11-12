import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/**
 * I-03: the nightly consistency check across service status, Inventory's custody trail and Metering's installed
 * meter. `disconnectionRemovesMeter` says whether the organization takes the meter off when it disconnects
 * (then a disconnected service with a meter still installed is flagged). `connectedWithoutMeter`: `after_removal`
 * flags a connected, active account whose service point once had a meter in the custody trail and has none now,
 * `always` flags every connected, active account without one, `off` never. `ownerUserId` answers the exceptions
 * (none: they wait in the team queue).
 */
export const consistencySettingSchema = z.object({
  enabled: z.boolean().default(true),
  disconnectionRemovesMeter: z.boolean().default(false),
  connectedWithoutMeter: z.enum(["off", "after_removal", "always"]).default("after_removal"),
  ownerUserId: z.uuid().nullable().default(null),
  /** Where a meter taken off at disconnection goes (a store id). Without one it stays in the custody of the technician who did the job. */
  disconnectionStoreId: z.uuid().nullable().default(null),
});
export type ConsistencySetting = z.infer<typeof consistencySettingSchema>;

export const consistencySetting = defineSetting<ConsistencySetting>({
  key: "inventory.consistency",
  module: "inventory",
  label: "Meter consistency check",
  description: "The nightly check that service status, the meter custody trail and the installed meter agree: whether it runs, whether disconnection removes the meter, and when a connected service without a meter is flagged.",
  schema: consistencySettingSchema,
  default: consistencySettingSchema.parse({}),
});
