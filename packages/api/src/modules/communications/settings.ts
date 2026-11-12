import { REMINDER_FEE_MODES } from "@flowless/shared-types";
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

/** N-01, N-06, N-07: which events Communications turns into messages, resends and opt-out keywords, per organization. */
export const triggersSettingSchema = z.object({
  /** A message when an invoice is issued (purpose invoice, template billing.invoice_issued). */
  billReady: z
    .object({
      /** The master switch. */
      enabled: z.boolean().default(true),
      /**
       * Per invoice type code: true sends, false does not. A code not listed follows the default
       * (`billReadySendsFor`: every type sends except `materials`). Stored versions without this field read as `{}`.
       */
      invoiceTypes: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.boolean()).default({}),
    })
    .default({ enabled: true, invoiceTypes: {} }),
  /** A reading reminder when Metering says a customer should be asked for a reading, or staff request a route's reminders. */
  readingReminder: z.object({ enabled: z.boolean().default(true) }).default({ enabled: true }),
  resend: z
    .object({
      /** Staff may resend a bill message a customer asked for. */
      allowed: z.boolean().default(true),
      maxPerInvoice: z.number().int().min(0).max(20).default(3),
      /** N-01: bill the customer for a requested resend. Off by default; the request is published for whoever bills it. */
      chargeCustomer: z.boolean().default(false),
    })
    .default({ allowed: true, maxPerInvoice: 3, chargeCustomer: false }),
  /** Whole-message keywords (case-insensitive) in an inbound SMS that opt the sender out or back in. */
  optOutKeywords: z.array(z.string().trim().min(1).max(30)).max(20).default(["STOP", "STOP ALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "ACHA"]),
  optInKeywords: z.array(z.string().trim().min(1).max(30)).max(20).default(["START", "UNSTOP", "YES"]),
});
export type TriggersSetting = z.infer<typeof triggersSettingSchema>;

export const triggersSetting = defineSetting<TriggersSetting>({
  key: "communications.triggers",
  module: "communications",
  label: "Message triggers",
  description: "Bill-ready and reading-reminder messages, resends customers ask for, and the keywords that opt a sender out or back in.",
  schema: triggersSettingSchema,
  default: triggersSettingSchema.parse({}),
});

/** N-05: the SMS wallet's alert and reconciliation limits, per organization. Amounts are integer minor units. */
export const walletSettingSchema = z.object({
  /** Alert when a currency's balance falls below this. 0 switches the alert off. */
  lowBalanceThreshold: z.number().int().min(0).max(1_000_000_000_000).default(0),
  /** The currency the threshold is in. */
  currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
  /** A difference between ledger and provider at or under this is not a variance. */
  varianceTolerance: z.number().int().min(0).max(1_000_000_000).default(0),
});
export type WalletSetting = z.infer<typeof walletSettingSchema>;

export const walletSetting = defineSetting<WalletSetting>({
  key: "communications.wallet",
  module: "communications",
  label: "SMS wallet",
  description: "The low-balance alert threshold and how much difference to the provider's figures is tolerated.",
  schema: walletSettingSchema,
  default: walletSettingSchema.parse({}),
});

/** N-06: the fee charged to a customer for a reading reminder. Off by default. */
export const reminderFeeSettingSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Integer minor units. */
    amount: z.number().int().min(0).max(1_000_000_000).default(0),
    currency: z.string().regex(/^[A-Z]{3}$/).default("KES"),
    /** When the fee comes due: when the provider confirms delivery (default) or when the message is accepted. */
    mode: z.enum(REMINDER_FEE_MODES).default("confirmed_delivery"),
  })
  .refine((v) => !v.enabled || v.amount > 0, { message: "A fee needs an amount above zero", path: ["amount"] });
export type ReminderFeeSetting = z.infer<typeof reminderFeeSettingSchema>;

export const reminderFeeSetting = defineSetting<ReminderFeeSetting>({
  key: "communications.reminderFee",
  module: "communications",
  label: "Reading-reminder fee",
  description: "A fee for a reading reminder, due on confirmed delivery (or on submission). Off by default.",
  schema: reminderFeeSettingSchema,
  default: reminderFeeSettingSchema.parse({}),
});

export const retryDelayMinutes = (s: DeliverySetting, attempts: number) => Math.min(s.retryBackoffMinutes * 2 ** Math.max(0, attempts - 1), 60);
