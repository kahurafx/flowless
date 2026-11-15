import { Badge } from "@/components/ui/badge";
import { lossStatusLabel, lossStatusTone, statusLabel, statusTone } from "@/lib/nrw-view";

/** A balance's status, always in words (never colour alone). */
export function NrwStatusBadge({ status }: { status: string }) {
  return <Badge variant={statusTone(status)}>{statusLabel(status)}</Badge>;
}

/** How a loss component's figure was got: measured, estimated, assumed or unavailable. */
export function LossStatusBadge({ status }: { status: string }) {
  return <Badge variant={lossStatusTone(status)}>{lossStatusLabel(status)}</Badge>;
}
