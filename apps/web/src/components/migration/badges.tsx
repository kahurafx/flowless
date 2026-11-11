import type { ImportBatchStatus } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { BATCH_STATUS_LABELS, BATCH_STATUS_TONES, COMPARISON_LABELS, COMPARISON_TONES, RECON_STATUS_LABELS, RECON_STATUS_TONES, type ComparisonStatusKey, type ReconciliationStatusKey } from "@/lib/migration-view";

export const BatchStatusBadge = ({ status }: { status: ImportBatchStatus }) => <Badge variant={BATCH_STATUS_TONES[status]}>{BATCH_STATUS_LABELS[status]}</Badge>;
export const ReconStatusBadge = ({ status }: { status: ReconciliationStatusKey }) => <Badge variant={RECON_STATUS_TONES[status]}>{RECON_STATUS_LABELS[status]}</Badge>;
export const ComparisonBadge = ({ status }: { status: ComparisonStatusKey }) => <Badge variant={COMPARISON_TONES[status]}>{COMPARISON_LABELS[status]}</Badge>;
