import Link from "next/link";
import type { CommitmentStatus, ExclusionReason, ServiceRequestResult, StageAction, TaskStatus } from "@flowless/shared-types";
import { Badge } from "@/components/ui/badge";
import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  COMMITMENT_STATUS_LABELS,
  COMMITMENT_STATUS_TONES,
  EXCLUSION_REASON_LABELS,
  REQUEST_RESULT_LABELS,
  REQUEST_RESULT_TONES,
  STAGE_ACTION_LABELS,
  TASK_STATUS_LABELS,
  TASK_STATUS_TONES,
} from "@/lib/collection-tasks-view";
import { cn } from "@/lib/utils";

/* Status is always words as well as colour (WCAG 1.4.1). */

export const TaskStatusBadge = ({ status }: { status: TaskStatus }) => <Badge variant={TASK_STATUS_TONES[status]}>{TASK_STATUS_LABELS[status]}</Badge>;
export const StageActionBadge = ({ action }: { action: StageAction }) => <Badge variant="secondary">{STAGE_ACTION_LABELS[action]}</Badge>;
export const CommitmentStatusBadge = ({ status }: { status: CommitmentStatus }) => <Badge variant={COMMITMENT_STATUS_TONES[status]}>{COMMITMENT_STATUS_LABELS[status]}</Badge>;
export const RequestResultBadge = ({ result }: { result: ServiceRequestResult | null }) =>
  result ? <Badge variant={REQUEST_RESULT_TONES[result]}>{REQUEST_RESULT_LABELS[result]}</Badge> : <Badge variant="info">Waiting</Badge>;
export const ExclusionReasonBadge = ({ reason }: { reason: ExclusionReason }) => <Badge variant="warning">{EXCLUSION_REASON_LABELS[reason]}</Badge>;

/** Links that switch a page's view (a tab strip that works without scripts). */
export function ViewLinks({ label, items, current }: { label: string; items: readonly { href: string; label: string; key: string }[]; current: string }) {
  return (
    <nav aria-label={label} className="mb-4 flex flex-wrap gap-1">
      {items.map((v) => (
        <Link
          key={v.key}
          href={v.href}
          aria-current={v.key === current ? "page" : undefined}
          className={cn("min-h-9 rounded-lg px-3 py-1.5 text-sm", v.key === current ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}
        >
          {v.label}
        </Link>
      ))}
    </nav>
  );
}

/** Previous and next page links for an offset-paged list. Hidden parts are absent, not disabled links. */
export function PageLinks({ previous, next }: { previous: string | null; next: string | null }) {
  if (!previous && !next) return null;
  return (
    <nav aria-label="Pages" className="mt-3 flex justify-between gap-2">
      {previous ? (
        <Button variant="outline" render={<Link href={previous} />}>
          <ArrowLeftIcon />
          Previous page
        </Button>
      ) : (
        <span />
      )}
      {next && (
        <Button variant="outline" render={<Link href={next} />}>
          Next page
          <ArrowRightIcon />
        </Button>
      )}
    </nav>
  );
}

/** The account as a link to its page with the customer's name. */
export function AccountLink({ number, name }: { number: string | null; name: string | null }) {
  if (!number) return <span className="text-muted-foreground">Account not shown</span>;
  return (
    <>
      <Link href={`/accounts/${encodeURIComponent(number)}`} className="font-medium text-primary hover:underline">
        {number}
      </Link>
      {name && <span className="block max-w-56 truncate text-xs text-muted-foreground">{name}</span>}
    </>
  );
}
