import { DISPOSITIONS, READING_OUTCOMES, billReadySendsFor, type Disposition, type ReadingOutcome } from "@flowless/shared-types";
import { amountText, parseAmount } from "./money-input";
import type { FormResult } from "./account-settings";
import { noticesToForm, summarizeNotices } from "./work-order-notices";

/*
 * The Billing and Metering configuration settings (K-10, NF-32) as data-driven forms. Each
 * setting is a list of fields; `valueToForm` turns the stored value into text and `valueFromForm`
 * builds the value to store, with the problems the form can find itself. The API validates
 * again with the setting's own schema, so these only keep a bad value from being sent.
 * Amounts in minor units are typed as money and stored as digit strings (never floats).
 */

export const POLICY_KEYS = {
  billingPolicy: "billing.policy",
  billingCycle: "billing.cycle",
  billingReview: "billing.review",
  billingFinalBill: "billing.finalBill",
  billingCorrections: "billing.corrections",
  revenueProtection: "billing.revenue_protection",
  meteringValidation: "metering.validation",
  meteringOutcomes: "metering.outcomes",
  meteringMisses: "metering.misses",
  meteringZero: "metering.zero_consumption",
  meteringPhotos: "metering.photos",
  meteringBulk: "metering.bulk_schedules",
  paymentsReceipts: "payments.receipts",
  paymentsPolling: "payments.polling",
  paymentsStatementFormat: "payments.statement_format",
  paymentsReconciliation: "payments.reconciliation",
  communicationsDelivery: "communications.delivery",
  communicationsTriggers: "communications.triggers",
  communicationsWallet: "communications.wallet",
  communicationsReminderFee: "communications.reminderFee",
  portalReadingDispute: "portal.readingDispute",
  portalComplaints: "portal.complaints",
  portalSecurity: "portal.security",
  paymentsPortalPay: "payments.portal_pay",
  inventoryValuation: "inventory.valuation",
  inventoryConsistency: "inventory.consistency",
  inventoryMaterialCharging: "inventory.materialCharging",
  collectionsRules: "collections.rules",
  collectionsCommitments: "collections.commitments",
  collectionsReconnection: "collections.reconnection",
  collectionsImported: "collections.includeImportedArrears",
  nrwAssumed: "nrw.assumedConsumption",
  nrwCoverage: "nrw.coverage",
  nrwLoss: "nrw.lossAssumptions",
  nrwWindows: "nrw.windows",
  nrwSchedule: "nrw.schedule",
  workOrdersNotifications: "work-orders.notifications",
} as const;
export const POLICY_KEY_LIST: readonly string[] = Object.values(POLICY_KEYS);
export const BILLING_KEYS = [POLICY_KEYS.billingPolicy, POLICY_KEYS.billingCycle, POLICY_KEYS.billingReview, POLICY_KEYS.billingFinalBill, POLICY_KEYS.billingCorrections, POLICY_KEYS.revenueProtection] as const;
export const METERING_KEYS = [POLICY_KEYS.meteringValidation, POLICY_KEYS.meteringPhotos, POLICY_KEYS.meteringOutcomes, POLICY_KEYS.meteringMisses, POLICY_KEYS.meteringZero, POLICY_KEYS.meteringBulk] as const;

export const PAYMENTS_KEYS = [POLICY_KEYS.paymentsReceipts, POLICY_KEYS.paymentsPolling, POLICY_KEYS.paymentsStatementFormat, POLICY_KEYS.paymentsReconciliation] as const;

export const COMMUNICATIONS_KEYS = [POLICY_KEYS.communicationsDelivery, POLICY_KEYS.communicationsTriggers, POLICY_KEYS.communicationsWallet, POLICY_KEYS.communicationsReminderFee] as const;

/** The Customer portal settings page (U-01, M-11, P-01). `payments.portal_pay` is offered only when Payments is licensed (the page skips a setting the API does not list). */
export const PORTAL_KEYS = [POLICY_KEYS.portalReadingDispute, POLICY_KEYS.portalComplaints, POLICY_KEYS.paymentsPortalPay, POLICY_KEYS.portalSecurity] as const;

/** The NRW settings page (R-01, R-02). */
export const NRW_KEYS = [POLICY_KEYS.nrwAssumed, POLICY_KEYS.nrwCoverage, POLICY_KEYS.nrwLoss, POLICY_KEYS.nrwWindows, POLICY_KEYS.nrwSchedule] as const;

/** The Work orders settings page (W-02, K-07, N-07). */
export const WORK_ORDERS_KEYS = [POLICY_KEYS.workOrdersNotifications] as const;

/** The Inventory settings page (I-01, I-03, I-05). */
export const INVENTORY_KEYS = [POLICY_KEYS.inventoryValuation, POLICY_KEYS.inventoryConsistency, POLICY_KEYS.inventoryMaterialCharging] as const;

/** `uuid` is a person or a store chosen from a list (`choices`); empty means none. `list` is a comma-separated list of short words (opt-out keywords). */
type Kind = "int" | "number" | "text" | "textarea" | "select" | "bool" | "money" | "list" | "uuid";

export interface FieldSpec {
  /** Dotted path into the stored value ("graceWindow.days"). */
  path: string;
  label: string;
  hint?: string;
  kind: Kind;
  min?: number;
  max?: number;
  /** Empty means null. */
  nullable?: boolean;
  /** Empty removes the field from the stored value (an optional field, not null); an object left empty goes too. */
  omitWhenEmpty?: boolean;
  options?: readonly { value: string; label: string }[];
  /** For a `uuid` field: which list the form offers (members or active stores). */
  choices?: "people" | "stores";
}

export interface PolicySpec {
  key: string;
  title: string;
  description: string;
  fields: readonly FieldSpec[];
}

const opts = (pairs: Record<string, string>) => Object.entries(pairs).map(([value, label]) => ({ value, label }));

export const DISPOSITION_LABELS: Record<Disposition, string> = {
  bill_actual: "Bill the actual reading",
  estimate: "Estimate",
  hold: "Hold the bill",
  standing_only: "Standing charges only",
  skip: "Skip the period",
};

export const OUTCOME_FIELD_LABELS: Record<ReadingOutcome, string> = {
  read_ok: "Read normally",
  meter_inaccessible: "Meter inaccessible",
  meter_faulty: "Meter faulty",
  no_meter_found: "No meter found",
  locked_premises: "Premises locked",
  dog_or_hazard: "Dog or hazard",
  customer_refused: "Customer refused",
  illegal_connection_suspected: "Illegal connection suspected",
};

export const POLICY_SPECS: Record<string, PolicySpec> = {
  [POLICY_KEYS.billingPolicy]: {
    key: POLICY_KEYS.billingPolicy,
    title: "Billing policy",
    description: "How consumption is priced and how an unread account is estimated (B-05, B-08, T-05).",
    fields: [
      { path: "tierScaling", label: "Tier bands over a long span", kind: "select", options: opts({ by_period: "Stretch the bands by the months the span covers", none: "Price as a single month" }) },
      { path: "usageInvoiceTypeCode", label: "Usage invoice type code", kind: "text", hint: "The Tariffs invoice type that cycle runs post usage bills under." },
      { path: "estimateMethod", label: "Estimate method", kind: "select", options: opts({ median: "Median of recent actual spans", trimmed_mean: "Trimmed mean", same_month_last_year: "Same month last year", last_actual: "Last actual span", fixed_minimum: "Fixed minimum", none: "Never estimate" }) },
      { path: "estimateAverageOf", label: "Spans an estimate uses", kind: "int", min: 1, max: 12 },
      { path: "estimateTrim", label: "Fraction dropped from each end (trimmed mean)", kind: "number", min: 0, max: 0.49, hint: "0.2 drops a fifth from each end." },
      { path: "estimateFixedMinimum", label: "Fixed minimum units a month", kind: "int", min: 0, max: 1_000_000, nullable: true, hint: "Empty: the fallback below applies." },
      { path: "estimateFallbackUnits", label: "Units when there is no history", kind: "int", min: 0, max: 1_000_000, nullable: true, hint: "Empty holds the bill (no history)." },
      { path: "noneAction", label: "When estimates are off", kind: "select", options: opts({ hold: "Hold the bill", standing_only: "Bill the standing charge only", skip: "Skip the period" }), hint: "The account is always flagged." },
      { path: "outlierCeilingUnitsPerMonth", label: "Hold a bill above this many units a month", kind: "int", min: 1, max: 1_000_000 },
      { path: "outlierFactor", label: "Flag a bill above this multiple of usual use", kind: "number", min: 0, max: 100, hint: "0 turns the check off." },
      { path: "meterDigits", label: "Dial digits (for rollover)", kind: "int", min: 3, max: 10 },
    ],
  },
  [POLICY_KEYS.billingCycle]: {
    key: POLICY_KEYS.billingCycle,
    title: "Billing cycle",
    description: "When bills are made and how often a route is billed (B-01). Read when a cycle is opened.",
    fields: [
      { path: "trigger", label: "Trigger", kind: "select", options: opts({ batch: "Batch: bill the route together", on_reading: "On each reading: bill as it clears" }) },
      { path: "frequency", label: "Frequency", kind: "select", options: opts({ monthly: "Monthly", bimonthly: "Every two months", quarterly: "Every three months" }) },
    ],
  },
  [POLICY_KEYS.billingReview]: {
    key: POLICY_KEYS.billingReview,
    title: "Bill review",
    description: "Review by exception (B-16): which bills may be approved in bulk, how many are spot-checked and when only an approver decides.",
    fields: [
      { path: "bulkApproveBelow", label: "Bulk-approve clean bills up to", kind: "money" },
      { path: "individualAbove", label: "Only an approver decides above", kind: "money", hint: "Cannot be below the bulk threshold." },
      { path: "sampleRate", label: "Share of clean bills spot-checked", kind: "number", min: 0, max: 1, hint: "0.05 is one in twenty." },
      { path: "sampleMinimum", label: "At least this many spot-checked", kind: "int", min: 0, max: 1000 },
    ],
  },
  [POLICY_KEYS.billingFinalBill]: {
    key: POLICY_KEYS.billingFinalBill,
    title: "Final bill timing",
    description:
      "When the final bill of a field disconnection is made (B-12). Immediate bills the closing reading as soon as the crew records it. Review records the disconnection at once but leaves the final bill in the pending list, so the office checks the month's disconnections at the start of the next billing cycle and issues or skips each one. The supply is never held back either way. A final bill that cannot be made at once (reading refused, bill held, no dial) waits in the list in both modes.",
    fields: [
      { path: "timing", label: "Make the final bill", kind: "select", options: opts({ immediate: "Immediately, when the disconnection is recorded", review: "After the office reviews it (pending list)" }) },
    ],
  },
  [POLICY_KEYS.billingCorrections]: {
    key: POLICY_KEYS.billingCorrections,
    title: "Billing corrections",
    description: "Who may post a correction without approval, when evidence is needed and the wording the customer sees (B-13, B-14).",
    fields: [
      { path: "graceWindow.basis", label: "Grace window runs to", kind: "select", options: opts({ invoice_due_date: "The original invoice's due date", days_after_issue: "A number of days after issue" }) },
      { path: "graceWindow.days", label: "Days after issue (and the fallback with no due date)", kind: "int", min: 0, max: 730 },
      { path: "largeDeviation.percent", label: "Evidence needed above this percent of the original", kind: "number", min: 0, max: 10000, hint: "0 turns the limit off." },
      { path: "largeDeviation.amount", label: "Evidence needed above this amount", kind: "money", hint: "0 turns the limit off." },
      { path: "creditTemplate", label: "Credit wording", kind: "textarea", hint: "Placeholders: {original_number} {period} {amount} {direction} {from} {to} {units}" },
      { path: "debitTemplate", label: "Debit wording", kind: "textarea" },
    ],
  },
  [POLICY_KEYS.revenueProtection]: {
    key: POLICY_KEYS.revenueProtection,
    title: "Revenue protection",
    description: "How far back a back-billing may reach and whether it needs approval (B-19).",
    fields: [
      { path: "backBillMaxMonths", label: "Back-billing reaches back at most (months)", kind: "int", min: 0, max: 120 },
      { path: "backBillRequiresApproval", label: "Back-billing needs an approved request", kind: "bool" },
    ],
  },
  [POLICY_KEYS.meteringValidation]: {
    key: POLICY_KEYS.meteringValidation,
    title: "Reading validation",
    description: "The expected-range, rollover and ceiling checks applied when a reading is recorded (M-05, M-07).",
    fields: [
      { path: "highFactor", label: "Flag consumption above this multiple of expected", kind: "number", min: 1, max: 1000 },
      { path: "lowFactor", label: "Flag consumption below this fraction of expected", kind: "number", min: 0, max: 1, hint: "0 switches the low check off." },
      { path: "historyIntervals", label: "Earlier intervals that make the expected use", kind: "int", min: 1, max: 12 },
      { path: "maxUnitsPerDay", label: "Hard ceiling in units a day", kind: "number", min: 0, nullable: true, hint: "Empty for none." },
      { path: "rolloverMaxFraction", label: "Rollover candidate when wrapped use is under this share of the dial", kind: "number", min: 0.01, max: 1 },
    ],
  },
  [POLICY_KEYS.meteringPhotos]: {
    key: POLICY_KEYS.meteringPhotos,
    title: "Reading photos",
    description: "Whether a reading a person enters needs a photo of the meter (M-04, M-05). A reading without one is still accepted and billed as usual; it waits in the exception queue for review.",
    fields: [{ path: "required", label: "A reading needs a photo of the meter", kind: "bool" }],
  },
  [POLICY_KEYS.meteringMisses]: {
    key: POLICY_KEYS.meteringMisses,
    title: "Missed readings",
    description: "How many visits in a row without a reading ask for a revisit, a customer self-read prompt and an escalation (M-09). 0 switches an action off.",
    fields: [
      { path: "revisitAfter", label: "Revisit after", kind: "int", min: 0, max: 24 },
      { path: "selfReadPromptAfter", label: "Self-read prompt after", kind: "int", min: 0, max: 24 },
      { path: "escalateAfter", label: "Escalate after", kind: "int", min: 0, max: 24 },
      { path: "maxConsecutiveEstimates", label: "Alert after this many estimates in a row", kind: "int", min: 1, max: 60, nullable: true, hint: "Empty for no cap." },
    ],
  },
  [POLICY_KEYS.meteringZero]: {
    key: POLICY_KEYS.meteringZero,
    title: "Zero consumption",
    description: "Zero consumption is billed and flagged; this many zero readings in a row open a meter check (M-10).",
    fields: [{ path: "streakAfter", label: "Open a meter check after", kind: "int", min: 0, max: 24, hint: "0 switches it off." }],
  },
  [POLICY_KEYS.paymentsReceipts]: {
    key: POLICY_KEYS.paymentsReceipts,
    title: "Receipt numbers",
    description: "How receipts are numbered (P-10). Numbers never go back: raising the first number skips ahead.",
    fields: [
      { path: "prefix", label: "Prefix", kind: "text", hint: "For example RCT-." },
      { path: "width", label: "Digits", kind: "int", min: 1, max: 12 },
      { path: "start", label: "First number", kind: "int", min: 1, max: 1_000_000_000 },
    ],
  },
  [POLICY_KEYS.paymentsPolling]: {
    key: POLICY_KEYS.paymentsPolling,
    title: "Provider polling",
    description: "The backstop for a dropped callback (P-07): pending pushes are checked at the provider after a wait.",
    fields: [
      { path: "enabled", label: "Check stuck pending payments at the provider", kind: "bool" },
      { path: "minAgeMinutes", label: "Wait before asking (minutes)", kind: "int", min: 1, max: 1440 },
      { path: "giveUpAfterHours", label: "Fail a push still pending after (hours)", kind: "int", min: 1, max: 720 },
      { path: "batch", label: "Payments checked per provider per run", kind: "int", min: 1, max: 200 },
    ],
  },
  [POLICY_KEYS.paymentsStatementFormat]: {
    key: POLICY_KEYS.paymentsStatementFormat,
    title: "Bank statement format",
    description: "How the bank's CSV maps to payments (P-01). A column is a header name or a 1-based position. Map either an amount or a credit column.",
    fields: [
      { path: "channel", label: "Channel", kind: "select", options: opts({ bank: "Bank", card: "Card", mpesa_c2b: "M-Pesa paybill" }) },
      { path: "currency", label: "Currency", kind: "text" },
      { path: "delimiter", label: "Delimiter", kind: "select", options: opts({ ",": "Comma", ";": "Semicolon", "\t": "Tab", "|": "Pipe" }) },
      { path: "hasHeader", label: "The first row is a header", kind: "bool" },
      { path: "skipLines", label: "Lines to skip at the top", kind: "int", min: 0, max: 50 },
      { path: "dateFormat", label: "Date format", kind: "select", options: opts({ "YYYY-MM-DD": "YYYY-MM-DD", "YYYY/MM/DD": "YYYY/MM/DD", "DD/MM/YYYY": "DD/MM/YYYY", "DD-MM-YYYY": "DD-MM-YYYY", "MM/DD/YYYY": "MM/DD/YYYY", "DD-MMM-YYYY": "DD-MMM-YYYY" }) },
      { path: "columns.reference", label: "Reference column", kind: "text" },
      { path: "columns.date", label: "Date column", kind: "text" },
      { path: "columns.amount", label: "Amount column", kind: "text", omitWhenEmpty: true, hint: "Leave empty if you map a credit column." },
      { path: "columns.credit", label: "Credit column", kind: "text", omitWhenEmpty: true, hint: "Blank or zero credits are skipped." },
      { path: "columns.accountReference", label: "Account number column", kind: "text", omitWhenEmpty: true },
      { path: "columns.narrative", label: "Narrative column", kind: "text", omitWhenEmpty: true },
      { path: "columns.payerName", label: "Payer name column", kind: "text", omitWhenEmpty: true },
      { path: "columns.payerPhone", label: "Payer phone column", kind: "text", omitWhenEmpty: true },
      { path: "accountPattern", label: "Account number pattern", kind: "text", omitWhenEmpty: true, hint: "A regular expression; group 1 is the account number, read from the narrative when there is no account column." },
    ],
  },
  [POLICY_KEYS.paymentsReconciliation]: {
    key: POLICY_KEYS.paymentsReconciliation,
    title: "Reconciliation rules",
    description: "What the daily three-way reconciliation treats as provider fees and whether agreeing payments are marked reconciled (P-08). A fee rule is basis points of the amount plus a fixed part in minor units; leave both empty for no rule.",
    fields: [
      { path: "autoReconcile", label: "Mark agreeing payments reconciled", kind: "bool" },
      { path: "toleranceMinor", label: "Fee tolerance (minor units)", kind: "int", min: 0, max: 1_000_000_000 },
      ...(["mpesa_c2b", "mpesa_stk", "bank", "card"] as const).flatMap((c) => [
        { path: `feeRules.${c}.bps`, label: `${c.replace("_", " ")} fee (basis points)`, kind: "int" as const, min: 0, max: 10_000, omitWhenEmpty: true },
        { path: `feeRules.${c}.fixed`, label: `${c.replace("_", " ")} fixed fee (minor units)`, kind: "int" as const, min: 0, max: 1_000_000_000, omitWhenEmpty: true },
      ]),
    ],
  },
  [POLICY_KEYS.communicationsDelivery]: {
    key: POLICY_KEYS.communicationsDelivery,
    title: "Message delivery",
    description: "Retries, holds and how long to wait for a delivery report before a message is failed (N-03).",
    fields: [
      { path: "maxAttempts", label: "Sending attempts before a message fails", kind: "int", min: 1, max: 10 },
      { path: "retryBackoffMinutes", label: "Wait before the second attempt (minutes)", kind: "int", min: 1, max: 60, hint: "Doubles each time, up to 60 minutes." },
      { path: "holdMinutes", label: "Hold when no provider is set up or the wallet is empty (minutes)", kind: "int", min: 1, max: 1440 },
      { path: "pollAfterMinutes", label: "Ask the provider about a message with no report after (minutes)", kind: "int", min: 1, max: 1440 },
      { path: "giveUpAfterHours", label: "Fail a message still without a report after (hours)", kind: "int", min: 1, max: 720 },
      { path: "batch", label: "Messages handled per sweep", kind: "int", min: 1, max: 500 },
    ],
  },
  [POLICY_KEYS.communicationsTriggers]: {
    key: POLICY_KEYS.communicationsTriggers,
    title: "Message triggers",
    description: "Which events become messages, resends customers ask for, and the words that opt a sender out or back in (N-01, N-06, N-07).",
    fields: [
      { path: "billReady.enabled", label: "Send a message when a bill is issued", kind: "bool" },
      { path: "readingReminder.enabled", label: "Send reading reminders", kind: "bool" },
      { path: "resend.allowed", label: "Staff may resend a bill message a customer asked for", kind: "bool" },
      { path: "resend.maxPerInvoice", label: "Resends allowed per invoice", kind: "int", min: 0, max: 20 },
      { path: "resend.chargeCustomer", label: "Charge the customer for a requested resend", kind: "bool", hint: "Off by default. The request is published; Billing does not charge it yet." },
      { path: "optOutKeywords", label: "Opt-out words", kind: "list", hint: "Whole-message replies, separated by commas. Not case-sensitive." },
      { path: "optInKeywords", label: "Opt-in words", kind: "list", hint: "Whole-message replies that lift an opt-out, separated by commas." },
    ],
  },
  [POLICY_KEYS.communicationsWallet]: {
    key: POLICY_KEYS.communicationsWallet,
    title: "SMS wallet thresholds",
    description: "The low-balance alert and how much difference to the provider's figures is tolerated (N-05). Amounts are in minor units (cents).",
    fields: [
      { path: "lowBalanceThreshold", label: "Alert when the balance falls below (minor units)", kind: "int", min: 0, max: 1_000_000_000_000, hint: "0 switches the alert off." },
      { path: "currency", label: "Currency of the threshold", kind: "text", hint: "Three letters, such as KES." },
      { path: "varianceTolerance", label: "Variance tolerated in reconciliation (minor units)", kind: "int", min: 0, max: 1_000_000_000 },
    ],
  },
  [POLICY_KEYS.communicationsReminderFee]: {
    key: POLICY_KEYS.communicationsReminderFee,
    title: "Reading-reminder fee",
    description: "A fee for a reading reminder (N-06). Off by default. The fee is published for Billing to charge; nothing is charged by this setting alone.",
    fields: [
      { path: "enabled", label: "Charge a fee for reading reminders", kind: "bool" },
      { path: "amount", label: "Fee (minor units)", kind: "int", min: 0, max: 1_000_000_000, hint: "Required above zero when switched on." },
      { path: "currency", label: "Currency", kind: "text" },
      { path: "mode", label: "Due", kind: "select", options: opts({ confirmed_delivery: "When the provider confirms delivery", on_submit: "When the provider accepts the message" }) },
    ],
  },
  [POLICY_KEYS.portalReadingDispute]: {
    key: POLICY_KEYS.portalReadingDispute,
    title: "Customer readings and bill disputes",
    description: "How long after a bill a customer's reading dispute is handled first, whether a dial photo is required and how many readings one customer may send a day (M-03, M-11).",
    fields: [
      { path: "windowDays", label: "Priority window after a bill is issued (days)", kind: "int", min: 0, max: 365, hint: "Inside it, with a photo, a dispute is high priority. Outside it the reading is still stored and compared." },
      { path: "photoRequired", label: "A dial photo is required for a bill dispute", kind: "bool" },
      { path: "perDayLimit", label: "Readings one customer may send a day", kind: "int", min: 1, max: 100 },
    ],
  },
  [POLICY_KEYS.portalComplaints]: {
    key: POLICY_KEYS.portalComplaints,
    title: "Customer complaints",
    description: "When an unassigned or unresolved complaint becomes overdue, and how many a customer may send a day (U-01). The categories customers choose from are edited below.",
    fields: [
      { path: "assignWithinHours", label: "Overdue if nobody has taken it after (hours)", kind: "int", min: 1, max: 720 },
      { path: "resolveWithinDays", label: "Overdue if unresolved after (days)", kind: "int", min: 1, max: 365 },
      { path: "perDayLimit", label: "Complaints one customer may send a day", kind: "int", min: 1, max: 100 },
    ],
  },
  [POLICY_KEYS.paymentsPortalPay]: {
    key: POLICY_KEYS.paymentsPortalPay,
    title: "Paying from the portal",
    description: "Limits on one M-Pesa push started by a customer in the portal (P-01). Amounts are in minor units (cents), so 1000 is 10.00.",
    fields: [
      { path: "minAmount", label: "Smallest payment (minor units)", kind: "int", min: 1, max: 1_000_000_000 },
      { path: "maxAmount", label: "Largest payment (minor units)", kind: "int", min: 1, max: 10_000_000_000 },
      { path: "perIdentityPerHour", label: "Pushes one customer may start an hour", kind: "int", min: 1, max: 1000 },
      { path: "perAccountPerHour", label: "Pushes one account may receive an hour", kind: "int", min: 1, max: 1000 },
    ],
  },
  [POLICY_KEYS.nrwCoverage]: {
    key: POLICY_KEYS.nrwCoverage,
    title: "Coverage",
    description: "The least share of a DMA's accounts that must have an actual bill covering every day of the window, or an assumed consumption, before its water balance is trusted (R-01). Below it the balance is still shown, flagged. An account with only an estimated bill, an unbilled meter or no category to assume from is not covered.",
    fields: [
      { path: "minimumShare", label: "Minimum share of accounts covered", kind: "number", min: 0, max: 1, hint: "0.8 means four in five accounts have an actual bill or an assumed consumption." },
      { path: "assumptionHeavyShare", label: "Assumed share that is too much", kind: "number", min: 0, max: 1, hint: "A balance whose assumed consumption is more than this share of its billed volume is flagged as leaning on assumptions. 0.5 is half." },
    ],
  },
  [POLICY_KEYS.nrwLoss]: {
    key: POLICY_KEYS.nrwLoss,
    title: "Loss assumptions",
    description: "Percentages assumed for apparent losses that nothing measures (R-02). Left empty, a component is shown as unavailable on the water balance and never counted as zero; typing 0 states a zero.",
    fields: [
      { path: "meterUnderRegistrationPercent", label: "Meter under-registration, percent of billed actual consumption", kind: "number", min: 0, max: 100, nullable: true, hint: "Empty: not set. 0: an explicit zero." },
      { path: "dataHandlingErrorPercent", label: "Data-handling error, percent of billed authorised consumption", kind: "number", min: 0, max: 100, nullable: true, hint: "Empty: not set. 0: an explicit zero." },
    ],
  },
  [POLICY_KEYS.nrwWindows]: {
    key: POLICY_KEYS.nrwWindows,
    title: "Balance windows",
    description: "The default length of the window a water balance covers (R-01).",
    fields: [{ path: "defaultDays", label: "Default window, days", kind: "int", min: 1, max: 366, nullable: true, hint: "Empty: the previous calendar month." }],
  },
  [POLICY_KEYS.nrwSchedule]: {
    key: POLICY_KEYS.nrwSchedule,
    title: "Balance schedule",
    description: "When water balances are computed by themselves (R-01). The checks for overdue bulk readings and DMAs without a bulk meter run every day whatever you choose here.",
    fields: [
      { path: "mode", label: "Compute", kind: "select", options: opts({ monthly: "Once a month, for the previous month", on_new_readings: "Every day, storing a balance when readings or bills changed", off: "Only when someone runs it" }) },
      { path: "dayOfMonth", label: "Day of the month (monthly)", kind: "int", min: 1, max: 28, hint: "Leave a few days after month end for the last readings and bills." },
      { path: "ownerUserId", label: "Owner of the NRW exceptions", kind: "uuid", choices: "people", nullable: true, hint: "Empty: they wait in the team queue." },
    ],
  },
  [POLICY_KEYS.inventoryValuation]: {
    key: POLICY_KEYS.inventoryValuation,
    title: "Stock valuation",
    description: "How the cost of stock leaving a store or a holder is worked out (I-01). Weighted average is the only method built; FIFO needs cost layers and is not offered.",
    fields: [{ path: "method", label: "Method", kind: "select", options: opts({ weighted_average: "Weighted average cost" }) }],
  },
  [POLICY_KEYS.inventoryConsistency]: {
    key: POLICY_KEYS.inventoryConsistency,
    title: "Meter consistency check",
    description: "The nightly check that service status, the meter custody trail and the installed meter agree (I-03). Each disagreement becomes an exception for the owner.",
    fields: [
      { path: "enabled", label: "Run the nightly check", kind: "bool" },
      { path: "disconnectionRemovesMeter", label: "Disconnecting a service removes its meter", kind: "bool", hint: "On: a disconnection by work order takes the meter off, and a disconnected service with a meter still installed is flagged." },
      { path: "connectedWithoutMeter", label: "Flag a connected service without a meter", kind: "select", options: opts({ after_removal: "After a meter was removed from it", always: "Every connected service without one", off: "Never" }) },
      { path: "ownerUserId", label: "Owner of the exceptions", kind: "uuid", choices: "people", nullable: true, hint: "Empty: they wait in the team queue." },
      { path: "disconnectionStoreId", label: "Store for a meter taken off at disconnection", kind: "uuid", choices: "stores", nullable: true, hint: "Empty: it stays with the technician who did the job." },
    ],
  },
  [POLICY_KEYS.inventoryMaterialCharging]: {
    key: POLICY_KEYS.inventoryMaterialCharging,
    title: "Charging customers for materials",
    description: "When on, a billable item used on a job for a customer account is charged to that account through Billing (I-05). Off by default. An item is charged only if it is also marked billable.",
    fields: [
      { path: "enabled", label: "Charge customers for billable materials", kind: "bool" },
      { path: "invoiceTypeCode", label: "Invoice type code", kind: "text", hint: "The Tariffs invoice type these charges are numbered under. The default is materials." },
      { path: "ownerUserId", label: "Owner of failed charges", kind: "uuid", choices: "people", nullable: true, hint: "Empty: the item's owner, else whoever recorded the use." },
    ],
  },
  [POLICY_KEYS.portalSecurity]: {
    key: POLICY_KEYS.portalSecurity,
    title: "Portal sign-in limits",
    description: "One-time code, claim code and session lifetimes, attempt limits and rate limits per hour (NF-05). Limits count every request, whether or not the number is known.",
    fields: [
      { path: "otp.length", label: "One-time code length (digits)", kind: "int", min: 4, max: 8 },
      { path: "otp.ttlMinutes", label: "One-time code valid for (minutes)", kind: "int", min: 1, max: 60 },
      { path: "otp.maxAttempts", label: "Wrong guesses before a code locks", kind: "int", min: 1, max: 10 },
      { path: "otp.resendAfterSeconds", label: "Wait before another code to the same number (seconds)", kind: "int", min: 0, max: 600 },
      { path: "limits.otpPerPhone", label: "Codes per phone an hour", kind: "int", min: 1, max: 100 },
      { path: "limits.otpPerAddress", label: "Codes per network address an hour", kind: "int", min: 1, max: 1000 },
      { path: "limits.otpPerOrganization", label: "Codes for the whole organization an hour", kind: "int", min: 1, max: 100000 },
      { path: "limits.failuresPerAddress", label: "Wrong codes per address an hour", kind: "int", min: 1, max: 1000 },
      { path: "limits.failuresPerPhone", label: "Wrong codes per phone an hour", kind: "int", min: 1, max: 1000 },
      { path: "limits.claimsPerIdentity", label: "Payment claims per customer an hour", kind: "int", min: 1, max: 1000 },
      { path: "limits.claimsPerAddress", label: "Payment claims per address an hour", kind: "int", min: 1, max: 1000 },
      { path: "session.ttlHours", label: "Session lasts (hours)", kind: "int", min: 1, max: 8760 },
      { path: "claim.ttlHours", label: "Claim code valid for (hours)", kind: "int", min: 1, max: 720 },
      { path: "claim.requireOtp", label: "Redeeming a claim code also needs a one-time code", kind: "bool", hint: "Applies when Communications is licensed." },
    ],
  },
  [POLICY_KEYS.collectionsReconnection]: {
    key: POLICY_KEYS.collectionsReconnection,
    title: "Reconnection fee",
    description: "Whether a reconnection carries a fee, charged through Billing as a one-off charge (D-03). Off by default. With the fee on, the charge item and invoice type must exist; if either is missing the reconnection still happens and an exception asks the office to charge it by hand.",
    fields: [
      { path: "fee.enabled", label: "Charge a reconnection fee", kind: "bool" },
      { path: "fee.chargeItemCode", label: "Charge item code", kind: "text", nullable: true, hint: "A Tariffs charge item, by code." },
      { path: "fee.invoiceTypeCode", label: "Invoice type code", kind: "text", nullable: true, hint: "The Tariffs invoice type the fee is numbered under." },
    ],
  },
  [POLICY_KEYS.collectionsImported]: {
    key: POLICY_KEYS.collectionsImported,
    title: "Imported legacy arrears",
    description: "Off by default: invoices, balances and adjustments imported from the legacy system start no collection stage, send no reminder and never reach the disconnection list. Rules look at what the platform billed itself, by amount and by date. Switch it on only after the imported balances have been reconciled and accepted; then the imported balance and its oldest due date count like any other arrears.",
    fields: [{ path: "enabled", label: "Collect imported legacy arrears", kind: "bool", hint: "Takes effect at the next run." }],
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function getPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((at, part) => (isObject(at) ? at[part] : undefined), value);
}

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let at = target;
  for (const part of parts.slice(0, -1)) {
    const next = at[part];
    if (isObject(next)) at = next;
    else {
      const made: Record<string, unknown> = {};
      at[part] = made;
      at = made;
    }
  }
  at[parts[parts.length - 1]!] = value;
}

function unsetPath(target: Record<string, unknown>, path: string) {
  const parts = path.split(".");
  const chain: Record<string, unknown>[] = [target];
  for (const part of parts.slice(0, -1)) {
    const next = chain[chain.length - 1]![part];
    if (!isObject(next)) return;
    chain.push(next);
  }
  delete chain[chain.length - 1]![parts[parts.length - 1]!];
  for (let i = chain.length - 1; i > 0; i -= 1) if (Object.keys(chain[i]!).length === 0) delete chain[i - 1]![parts[i - 1]!];
}

/** An invoice type the organization has (code and name), as the triggers form lists them. */
export interface InvoiceTypeChoice {
  code: string;
  name: string;
}

/**
 * N-01: `communications.triggers` with one switch per invoice type under "send a message when a bill is issued".
 * The fields are `billReady.invoiceTypes.<code>`; codes are lower-case words and underscores, so the dotted path is safe.
 */
export function triggersSpecFor(spec: PolicySpec, types: readonly InvoiceTypeChoice[]): PolicySpec {
  if (spec.key !== POLICY_KEYS.communicationsTriggers || types.length === 0) return spec;
  const at = spec.fields.findIndex((f) => f.path === "billReady.enabled") + 1;
  const perType: FieldSpec[] = types.map((t) => ({ path: `billReady.invoiceTypes.${t.code}`, label: `Bills of type "${t.name}" (${t.code})`, kind: "bool" }));
  return { ...spec, fields: [...spec.fields.slice(0, at), ...perType, ...spec.fields.slice(at)] };
}

/** The stored value with each listed invoice type's effective choice filled in (a type never configured shows its default). */
export function triggersValueFor(value: unknown, types: readonly InvoiceTypeChoice[]): unknown {
  if (!isObject(value) || types.length === 0) return value;
  const billReady = isObject(value.billReady) ? value.billReady : {};
  const stored = isObject(billReady.invoiceTypes) ? (billReady.invoiceTypes as Record<string, boolean>) : {};
  const effective = { ...stored };
  for (const t of types) effective[t.code] = billReadySendsFor(stored, t.code);
  return { ...value, billReady: { ...billReady, invoiceTypes: effective } };
}

/** The text each field of a setting starts with. */
export function valueToForm(spec: PolicySpec, value: unknown, currency: string): Record<string, string> {
  return Object.fromEntries(
    spec.fields.map((f) => {
      const v = getPath(value, f.path);
      if (v === null || v === undefined) return [f.path, ""];
      if (f.kind === "bool") return [f.path, v === true ? "true" : "false"];
      if (f.kind === "list") return [f.path, Array.isArray(v) ? v.join(", ") : ""];
      if (f.kind === "money") return [f.path, typeof v === "string" && /^\d+$/.test(v) ? amountText(BigInt(v), currency) : ""];
      return [f.path, String(v)];
    }),
  );
}

/** The value to store from the form's text, or what is wrong. `base` carries stored fields the form does not edit. */
export function valueFromForm(spec: PolicySpec, form: Record<string, string>, currency: string, base: unknown = {}): FormResult<unknown> {
  const result = valueFromFormAll(spec, form, currency, base);
  if (result.ok && spec.key === POLICY_KEYS.communicationsTriggers) dropUnconfiguredInvoiceTypes(result.value, base);
  return result;
}

/**
 * N-01: a type the organization never configured and whose choice is still the default is not stored, so an unrelated
 * save does not pin it (and a later change of the default still applies). Choices already stored are kept.
 */
function dropUnconfiguredInvoiceTypes(value: unknown, base: unknown) {
  const chosen = getPath(value, "billReady.invoiceTypes");
  if (!isObject(chosen)) return;
  const before = getPath(base, "billReady.invoiceTypes");
  const had = isObject(before) ? before : {};
  for (const [code, on] of Object.entries(chosen)) if (!(code in had) && on === billReadySendsFor({}, code)) delete chosen[code];
}

function valueFromFormAll(spec: PolicySpec, form: Record<string, string>, currency: string, base: unknown = {}): FormResult<unknown> {
  const problems: string[] = [];
  const out: Record<string, unknown> = structuredClone(isObject(base) ? base : {});
  for (const f of spec.fields) {
    const text = (form[f.path] ?? "").trim();
    if (f.kind === "bool") {
      setPath(out, f.path, text === "true");
      continue;
    }
    if (text === "") {
      if (f.omitWhenEmpty) unsetPath(out, f.path);
      else if (f.nullable) setPath(out, f.path, null);
      else problems.push(`${f.label} is required`);
      continue;
    }
    switch (f.kind) {
      case "int":
      case "number": {
        const n = Number(text);
        if (!Number.isFinite(n) || (f.kind === "int" && !Number.isInteger(n)) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
          problems.push(`${f.label}: ${f.kind === "int" ? "a whole number" : "a number"}${f.min !== undefined && f.max !== undefined ? ` from ${f.min} to ${f.max}` : f.min !== undefined ? ` of at least ${f.min}` : ""}`);
        } else setPath(out, f.path, n);
        break;
      }
      case "money": {
        const minor = parseAmount(text, currency, { allowZero: true });
        if (minor === null) problems.push(`${f.label}: enter an amount like 1250.00`);
        else setPath(out, f.path, minor.toString());
        break;
      }
      case "list": {
        const words = [...new Set(text.split(",").map((w) => w.trim()).filter(Boolean))];
        if (words.some((w) => w.length > 30) || words.length > 20) problems.push(`${f.label}: up to 20 words of at most 30 characters`);
        else setPath(out, f.path, words);
        break;
      }
      case "uuid":
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) problems.push(`${f.label}: choose from the list`);
        else setPath(out, f.path, text);
        break;
      case "select":
        if (!f.options?.some((o) => o.value === text)) problems.push(`${f.label}: choose one of the options`);
        else setPath(out, f.path, text);
        break;
      default:
        setPath(out, f.path, text);
    }
  }
  if (spec.key === POLICY_KEYS.communicationsReminderFee && problems.length === 0 && getPath(out, "enabled") === true && Number(getPath(out, "amount")) <= 0) problems.push("A fee needs an amount above zero");
  if (spec.key === POLICY_KEYS.communicationsWallet && problems.length === 0 && !/^[A-Z]{3}$/.test(String(getPath(out, "currency")))) problems.push("Currency: three capital letters, such as KES");
  const review = spec.key === POLICY_KEYS.billingReview;
  if (review && problems.length === 0) {
    const bulk = BigInt(String(getPath(out, "bulkApproveBelow")));
    const individual = BigInt(String(getPath(out, "individualAbove")));
    if (individual < bulk) problems.push("The individual-approval threshold cannot be below the bulk threshold");
  }
  return problems.length ? { ok: false, problems } : { ok: true, value: out };
}

/* ---------- outcome mapping (M-06) ---------- */

export type OutcomeForm = Record<ReadingOutcome, Disposition | "">;

export function outcomesToForm(value: unknown): OutcomeForm {
  const v = isObject(value) ? value : {};
  return Object.fromEntries(READING_OUTCOMES.map((o) => [o, DISPOSITIONS.find((d) => d === v[o]) ?? ""])) as OutcomeForm;
}

/** Only the overrides are stored: an outcome left on "engine default" is left out. */
export function outcomesFromForm(form: OutcomeForm): FormResult<Partial<Record<ReadingOutcome, Disposition>>> {
  const value: Partial<Record<ReadingOutcome, Disposition>> = {};
  for (const o of READING_OUTCOMES) if (form[o]) value[o] = form[o];
  return { ok: true, value };
}

/* ---------- bulk meter schedules (M-12) ---------- */

/** The API's `BULK_TASK_MODES`: whether reading jobs are raised, besides saying when a reading is due. */
export const BULK_TASK_MODES = ["off", "one_off", "repeating"] as const;
export type BulkTaskMode = (typeof BULK_TASK_MODES)[number];
export const BULK_MODE_LABELS: Record<BulkTaskMode, string> = {
  off: "Off: no reading jobs",
  one_off: "One-off: one job on the start date",
  repeating: "Repeating: a job every few days",
};
const DEFAULT_EVERY_DAYS = 30;

export interface ScheduleRow {
  dmaId: string;
  everyDays: string;
  startDate: string;
  mode: BulkTaskMode;
  /** "" for no end. Used only while repeating, but kept whatever the mode. */
  endDate: string;
  /** "" for nobody. Used only while jobs are on, but kept whatever the mode. */
  assigneeUserId: string;
}
export const emptySchedule: ScheduleRow = { dmaId: "", everyDays: String(DEFAULT_EVERY_DAYS), startDate: "", mode: "off", endDate: "", assigneeUserId: "" };

/** The stored value as rows. Versions saved before reading jobs have no mode, end date or assignee. */
export function schedulesToForm(value: unknown): ScheduleRow[] {
  const list = isObject(value) && Array.isArray(value.schedules) ? value.schedules : [];
  return list.flatMap((s) => {
    if (!isObject(s)) return [];
    return [
      {
        dmaId: String(s.dmaId ?? ""),
        everyDays: String(s.everyDays ?? ""),
        startDate: String(s.startDate ?? ""),
        mode: BULK_TASK_MODES.find((m) => m === s.mode) ?? "off",
        endDate: String(s.endDate ?? ""),
        assigneeUserId: String(s.assigneeUserId ?? ""),
      },
    ];
  });
}

export interface StoredSchedule {
  dmaId: string;
  everyDays: number;
  startDate: string;
  mode: BulkTaskMode;
  endDate: string | null;
  assigneeUserId: string | null;
}

export function schedulesFromForm(rows: readonly ScheduleRow[]): FormResult<{ schedules: StoredSchedule[] }> {
  const problems: string[] = [];
  const seen = new Set<string>();
  const schedules = rows.map((r, i): StoredSchedule => {
    let everyDays = Number(r.everyDays);
    if (!r.dmaId) problems.push(`Schedule ${i + 1}: choose a DMA`);
    else if (seen.has(r.dmaId)) problems.push(`Schedule ${i + 1}: that DMA already has a schedule`);
    seen.add(r.dmaId);
    if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > 366) {
      // A one-off hides the interval (it is ignored), so a bad one there must not block the save.
      if (r.mode === "one_off") everyDays = DEFAULT_EVERY_DAYS;
      else problems.push(`Schedule ${i + 1}: days between readings, 1 to 366`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.startDate)) problems.push(`Schedule ${i + 1}: choose a start date`);
    if (r.mode === "repeating" && r.endDate !== "" && r.endDate < r.startDate) problems.push(`Schedule ${i + 1}: the end date cannot be before the start date`);
    return { dmaId: r.dmaId, everyDays, startDate: r.startDate, mode: r.mode, endDate: r.endDate || null, assigneeUserId: r.assigneeUserId || null };
  });
  return problems.length ? { ok: false, problems } : { ok: true, value: { schedules } };
}

/**
 * The assignee choice of one schedule: the staff who can be given the DMA's jobs (`eligible`; null when that is not
 * known), plus the stored assignee when they are not among them, so they are shown and kept rather than dropped. The
 * warning never blocks a save: the API accepts any assignee and checks when each job is raised.
 */
export function assigneeChoice(
  row: Pick<ScheduleRow, "dmaId" | "mode" | "assigneeUserId">,
  { jobsAvailable, eligible, people }: { jobsAvailable: boolean; eligible: readonly string[] | null; people: readonly { value: string; label: string }[] },
): { options: { value: string; label: string }[]; warning: string | null } {
  const chosen = row.assigneeUserId;
  const nameFor = (id: string) => people.find((p) => p.value === id)?.label ?? "A colleague";
  const known = jobsAvailable ? eligible : null;
  const options = (known ?? []).map((id) => ({ value: id, label: nameFor(id) })).sort((a, b) => a.label.localeCompare(b.label));
  const outside = chosen !== "" && !options.some((o) => o.value === chosen);
  if (outside) options.push({ value: chosen, label: known ? `${nameFor(chosen)} (not eligible)` : nameFor(chosen) });

  let warning: string | null = null;
  if (row.mode !== "off" && jobsAvailable) {
    if (!row.dmaId) warning = "Choose a DMA to see who can be assigned.";
    else if (!known) warning = "Who can be assigned in this DMA could not be checked.";
    else if (outside) warning = `${nameFor(chosen)} cannot be given this DMA's jobs (not a member, does not carry out jobs, or their coverage leaves it out). No job is raised until that changes or you choose someone else.`;
    else if (known.length === 0) warning = "Nobody who carries out jobs covers this DMA, so no job can be raised.";
    else if (!chosen) warning = "No assignee: no job is raised, and an exception is opened, until you choose one.";
  }
  return { options, warning };
}

/** Ids as names in a version's summary; without them the line still says whether somebody is assigned. */
export interface SummaryNames {
  dma?: (id: string) => string | undefined;
  person?: (id: string) => string | undefined;
}

function summarizeSchedules(value: unknown, names: SummaryNames): string {
  const rows = schedulesToForm(value);
  if (!rows.length) return "No schedules";
  const jobs = rows
    .filter((r) => r.mode !== "off")
    .map((r) => {
      const who = r.assigneeUserId ? (names.person?.(r.assigneeUserId) ?? "assigned") : "no assignee";
      const when =
        r.mode === "one_off"
          ? `one job on ${r.startDate}`
          : `a job ${r.everyDays === "1" ? "daily" : `every ${r.everyDays} days`} from ${r.startDate}${r.endDate ? ` to ${r.endDate}` : ""}`;
      return `${names.dma?.(r.dmaId) ?? "a DMA"}: ${when}, ${who}`;
    });
  return [`${rows.length} DMA schedule${rows.length === 1 ? "" : "s"}`, ...(jobs.length ? jobs : ["no reading jobs"])].join("; ");
}

/* ---------- assumed consumption per tariff category code (R-02) ---------- */

export interface AssumedRow {
  code: string;
  units: string;
}
export const emptyAssumed: AssumedRow = { code: "", units: "" };

export function assumedToForm(value: unknown): AssumedRow[] {
  const map = isObject(value) && isObject(value.unitsPerMonth) ? value.unitsPerMonth : {};
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, units]) => ({ code, units: String(units) }));
}

export function assumedFromForm(rows: readonly AssumedRow[]): FormResult<{ unitsPerMonth: Record<string, number> }> {
  const problems: string[] = [];
  const unitsPerMonth: Record<string, number> = {};
  rows.forEach((r, i) => {
    const code = r.code.trim();
    const n = Number(r.units);
    if (!code) problems.push(`Row ${i + 1}: enter the tariff category code`);
    else if (code in unitsPerMonth) problems.push(`Row ${i + 1}: ${code} is already listed`);
    if (r.units.trim() === "" || !Number.isFinite(n) || n < 0 || n > 1_000_000) problems.push(`Row ${i + 1}: units a month, 0 to 1,000,000`);
    if (code) unitsPerMonth[code] = n;
  });
  return problems.length ? { ok: false, problems } : { ok: true, value: { unitsPerMonth } };
}

/** How each loss assumption stands, in words: "not set" (the component is unavailable) is never confused with a stated zero (R-02). */
export function lossAssumptionStates(value: unknown): { label: string; set: boolean; text: string }[] {
  const one = (label: string, path: string) => {
    const v = getPath(value, path);
    if (typeof v !== "number") return { label, set: false, text: "Not set: shown as unavailable on the water balance" };
    return { label, set: true, text: v === 0 ? "0 percent: an explicit zero" : `${v} percent` };
  };
  return [one("Meter under-registration", "meterUnderRegistrationPercent"), one("Data-handling error", "dataHandlingErrorPercent")];
}

/** A short line for the version history. */
export function summarizePolicy(key: string, value: unknown, names: SummaryNames = {}): string {
  if (key === POLICY_KEYS.nrwLoss) return lossAssumptionStates(value).map((s) => `${s.label.toLowerCase()}: ${s.set ? s.text.split(":")[0] : "not set"}`).join("; ");
  if (key === POLICY_KEYS.nrwAssumed) {
    const n = assumedToForm(value).length;
    return n ? `${n} categor${n === 1 ? "y" : "ies"} assumed` : "Nothing assumed";
  }
  if (key === POLICY_KEYS.meteringOutcomes) {
    const n = outcomesToForm(value);
    const changed = READING_OUTCOMES.filter((o) => n[o]);
    return changed.length ? `${changed.length} outcome${changed.length === 1 ? "" : "s"} changed from the default` : "Engine defaults";
  }
  if (key === POLICY_KEYS.meteringBulk) return summarizeSchedules(value, names);
  if (key === POLICY_KEYS.workOrdersNotifications) return summarizeNotices(noticesToForm(value));
  const spec = POLICY_SPECS[key];
  if (!spec) return "";
  const parts = spec.fields
    .filter((f) => f.kind !== "textarea")
    .slice(0, 3)
    .map((f) => {
      const v = getPath(value, f.path);
      const shown = v === null || v === undefined ? "none" : f.kind === "select" ? (f.options?.find((o) => o.value === v)?.label ?? String(v)) : f.kind === "uuid" ? "chosen" : String(v);
      return `${f.label.toLowerCase()}: ${shown}`;
    });
  return parts.join("; ");
}
