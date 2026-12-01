import type { AgeBucket, ApplicationStage, CommercialStatus, ExceptionType, ServiceStatus } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { applicationStageLabel } from "@/lib/account-labels";

type Tone = "success" | "warning" | "info" | "destructive" | "secondary" | "outline";

const commercial: Record<CommercialStatus, { label: string; tone: Tone }> = {
  NEW: { label: "New", tone: "info" },
  PENDING_PAYMENT: { label: "Pending payment", tone: "warning" },
  ACTIVE: { label: "Active", tone: "success" },
  DORMANT: { label: "Dormant", tone: "secondary" },
  TERMINATED: { label: "Terminated", tone: "outline" },
};

/** Commercial status (C-03). */
export function CommercialStatusBadge({ status }: { status: CommercialStatus }) {
  const { label, tone } = commercial[status];
  return <Badge variant={tone}>{label}</Badge>;
}

/** Service status: the second, independent axis (C-03). The reason is shown on hover. */
export function ServiceStatusBadge({ service }: { service: ServiceStatus }) {
  return service.state === "CONNECTED" ? (
    <Badge variant="outline">Connected</Badge>
  ) : (
    <Badge variant="destructive" title={service.reason}>
      Disconnected
    </Badge>
  );
}

const stageTone: Record<ApplicationStage, Tone> = {
  enquiry: "secondary",
  survey: "info",
  application: "info",
  invoice: "warning",
  payment: "warning",
  installation: "info",
  ready: "success",
  converted: "success",
  rejected: "destructive",
  cancelled: "outline",
};

/** Where an application for a new connection stands (C-05). */
export function ApplicationStageBadge({ stage }: { stage: ApplicationStage }) {
  return <Badge variant={stageTone[stage]}>{applicationStageLabel[stage]}</Badge>;
}

const age: Record<AgeBucket, Tone> = { fresh: "success", ageing: "warning", overdue: "destructive" };

/** Exception age in the organization's calendar days, derived at read time (`exceptionAge`; NF-24, NF-33). */
export function AgeBadge({ days, bucket }: { days: number; bucket: AgeBucket }) {
  return (
    <Badge variant={age[bucket]} className="tabular">
      {days === 0 ? "Today" : days === 1 ? "1 day" : `${days} days`}
    </Badge>
  );
}

export const exceptionTypeLabel: Record<ExceptionType, string> = {
  UNBILLED_ACCOUNT: "Unbilled account",
  CORRECTION_NEEDED: "Correction needed",
  REVENUE_CASE: "Revenue case",
  FINAL_BILL_PENDING: "Final bill pending",
  MISSED_CALLBACK: "Missed callback",
  MISSING_AT_PROVIDER: "Missing at provider",
  AMOUNT_MISMATCH: "Amount mismatch",
  DUPLICATE_PAYMENT: "Duplicate payment",
  PROVIDER_FEES: "Provider fees",
  LEDGER_PAYMENT_MISMATCH: "Ledger mismatch",
  WALLET_VARIANCE: "SMS wallet variance",
  WALLET_LOW_BALANCE: "SMS wallet low",
  IMPORT_FAILURE: "Data import",
  WEBHOOK_FAILURE: "Webhook delivery",
  READING_EXCEPTION: "Reading",
  READING_DISAGREEMENT: "Reading disagreement",
  READING_PHOTO_MISSING: "Reading without photo",
  COMPLAINT_OPEN: "Customer complaint",
  LOW_STOCK: "Low stock",
  METER_JOB_NOT_APPLIED: "Meter job not applied",
  METER_CONSISTENCY: "Meter and service mismatch",
  MATERIAL_CHARGE_FAILED: "Material charge failed",
  SERVICE_JOB_NOT_APPLIED: "Service job not applied",
  DISCONNECTION_NOT_EXECUTED: "Disconnection not carried out",
  WRITE_OFF_NOT_POSTED: "Write-off not posted",
  DISPUTE_REBATE_FAILED: "Dispute rebate not posted",
  BULK_READING_JOB_NOT_RAISED: "Bulk reading job not raised",
  NRW_BULK_READING_MISSING: "Bulk reading overdue",
  NRW_NEGATIVE_BALANCE: "Negative water balance",
  NRW_NO_BULK_METER: "DMA without a bulk meter",
  NRW_LOW_COVERAGE: "Low billing coverage",
  NRW_NEGATIVE_REAL_LOSS: "Loss assumptions exceed NRW",
  UNMATCHED_PAYMENT: "Unmatched payment",
  UNDELIVERED_MESSAGE: "Undelivered message",
  STALE_ACTIVATION: "Stale activation",
  DATA_QUALITY: "Data quality",
  STUCK_COMMITMENT: "Commitment",
  NO_BASELINE: "No baseline",
  JOB_FAILURE: "Job failure",
  EVENT_FAILURE: "Event delivery",
  APPROVAL_OVERDUE: "Approval overdue",
  WORK_ORDER_OVERDUE: "Work order overdue",
  ACCOUNT_NOT_ACTIVE_WITH_METER: "Meter installed, not active",
};
