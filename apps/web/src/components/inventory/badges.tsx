import { AlertTriangleIcon } from "lucide-react";
import type { MaterialChargeStatus, SerialStatus } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { CHARGE_STATUS_LABELS, CHARGE_STATUS_TONES, SERIAL_STATUS_LABELS, SERIAL_STATUS_TONES } from "@/lib/inventory-view";

/** A meter's status (I-01): always words, never colour alone. */
export function SerialStatusBadge({ status }: { status: SerialStatus | null }) {
  return status ? <Badge variant={SERIAL_STATUS_TONES[status]}>{SERIAL_STATUS_LABELS[status]}</Badge> : <Badge variant="outline">Unknown</Badge>;
}

export function ChargeStatusBadge({ status }: { status: MaterialChargeStatus }) {
  return <Badge variant={CHARGE_STATUS_TONES[status]}>{CHARGE_STATUS_LABELS[status]}</Badge>;
}

/** At or below the reorder level: an icon and words. */
export function LowStockBadge() {
  return (
    <Badge variant="warning">
      <AlertTriangleIcon aria-hidden />
      Low stock
    </Badge>
  );
}
