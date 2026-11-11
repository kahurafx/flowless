import type { CampaignStatus, MessageState } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { CAMPAIGN_STATUS_LABELS, CAMPAIGN_STATUS_TONES, MESSAGE_STATE_LABELS, MESSAGE_STATE_TONES } from "@/lib/communications-view";

/** A message's state (N-01), the same labels and tones on every Communications screen. */
export function MessageStateBadge({ state }: { state: MessageState }) {
  return <Badge variant={MESSAGE_STATE_TONES[state]}>{MESSAGE_STATE_LABELS[state]}</Badge>;
}

export function CampaignStatusBadge({ status }: { status: CampaignStatus }) {
  return <Badge variant={CAMPAIGN_STATUS_TONES[status]}>{CAMPAIGN_STATUS_LABELS[status]}</Badge>;
}
