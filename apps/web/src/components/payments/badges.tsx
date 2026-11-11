import type { PaymentState, ReconciliationKind } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { PAYMENT_STATE_LABELS, PAYMENT_STATE_TONES, RECONCILIATION_KIND_LABELS, RECONCILIATION_KIND_TONES } from "@/lib/payments-view";

/** A payment's state (P-05), the same labels and tones on every Payments screen. */
export function PaymentStateBadge({ state }: { state: PaymentState }) {
  return <Badge variant={PAYMENT_STATE_TONES[state]}>{PAYMENT_STATE_LABELS[state]}</Badge>;
}

/** What reconciliation said about one item (P-08). */
export function ReconciliationKindBadge({ kind, accepted }: { kind: ReconciliationKind; accepted?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge variant={RECONCILIATION_KIND_TONES[kind]}>{RECONCILIATION_KIND_LABELS[kind]}</Badge>
      {accepted && <Badge variant="outline">Accepted</Badge>}
    </span>
  );
}
