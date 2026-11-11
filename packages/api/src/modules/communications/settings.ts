import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/** N-03: retries, holds and the delivery-report backstop, per organization (NF-32). */
export const deliverySettingSchema = z.object({
  /** Sending attempts before a message fails and goes to the fallback queue. */
  maxAttempts: z.number().int().min(1).max(10).default(5),
  /** Wait before attempt 2; doubles each time, capped at 60 minutes. */
  retryBackoffMinutes: z.number().int().min(1).max(60).default(2),
  /** How long a message waits when the provider is not set up or the wallet cannot cover it. */
  holdMinutes: z.number().int().min(1).max(1440).default(15),
  /** A submitted message with no report is asked about at the provider after this long. */
  pollAfterMinutes: z.number().int().min(1).max(1440).default(15),
  /** A submitted message still without a report after this long is failed visibly. */
  giveUpAfterHours: z.number().int().min(1).max(720).default(72),
  /** Messages handled per sweep run. */
  batch: z.number().int().min(1).max(500).default(100),
});
export type DeliverySetting = z.infer<typeof deliverySettingSchema>;

export const deliverySetting = defineSetting<DeliverySetting>({
  key: "communications.delivery",
  module: "communications",
  label: "Message delivery",
  description: "Retries, holds and how long to wait for a delivery report before a message is failed.",
  schema: deliverySettingSchema,
  default: deliverySettingSchema.parse({}),
});

export const retryDelayMinutes = (s: DeliverySetting, attempts: number) => Math.min(s.retryBackoffMinutes * 2 ** Math.max(0, attempts - 1), 60);
