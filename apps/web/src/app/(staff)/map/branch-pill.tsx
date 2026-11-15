"use client";

import { CheckIcon, ChevronsUpDownIcon, ClipboardListIcon, GitBranchIcon, GitMergeIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { BranchChoice } from "@/data/gis";
import { cn } from "@/lib/utils";
import { branchHref, branchOptionLabel } from "./map-view";

/**
 * Which version of the network is on screen: the live one, a job's branch or a personal field branch.
 * Edits here are proposals on that branch until someone with `gis:post` posts it. The pill names the
 * branch, opens the chooser, and links to the job and to the review.
 */
export function BranchPill({
  branch,
  choices,
  job,
  canPost,
  writable,
  why,
}: {
  branch: string;
  choices: BranchChoice[];
  job: { id: string; code: string; title: string; status: string; branch: string | null } | null;
  canPost: boolean;
  writable: boolean;
  /** Why this member cannot edit here, when they cannot. */
  why: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const current = choices.find((c) => c.branch === branch);
  const label = current ? branchOptionLabel(current) : branch;
  const live = branch === "main";
  return (
    <div className="floating-card pointer-events-auto flex max-w-full min-w-0 items-center gap-1 rounded-full py-1 pr-1 pl-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={`Branch: ${label}. Change branch`}
          className="flex min-h-9 min-w-0 items-center gap-2 rounded-full px-3 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="max-w-[9rem] truncate sm:max-w-[16rem]">{label}</span>
          <Badge variant={live ? "success" : "info"} className="max-sm:hidden">
            {live ? "Live" : "Proposal"}
          </Badge>
          <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </PopoverTrigger>
        <PopoverContent align="center" className="w-80 max-w-[calc(100vw-2rem)] p-2">
          <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">Show the network of</p>
          <ul className="grid max-h-64 gap-0.5 overflow-y-auto" aria-label="Branches">
            {choices.map((c) => (
              <li key={c.branch}>
                <button
                  type="button"
                  aria-current={c.branch === branch ? "true" : undefined}
                  onClick={() => {
                    setOpen(false);
                    if (c.branch !== branch) router.push(branchHref(c.branch, job));
                  }}
                  className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CheckIcon className={cn("size-4 shrink-0", c.branch === branch ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{branchOptionLabel(c)}</span>
                </button>
              </li>
            ))}
          </ul>
          {(job || canPost) && (
            <div className="mt-2 grid gap-0.5 border-t pt-2">
              {job && (
                <Link href={`/work-orders/${job.id}`} className="flex min-h-9 items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                  <ClipboardListIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="font-mono text-xs">{job.code}</span>
                  <span className="min-w-0 truncate">{job.title}</span>
                </Link>
              )}
              {canPost && (
                <Link
                  href={live ? "/map/reconcile" : `/map/reconcile/${encodeURIComponent(branch)}`}
                  className="flex min-h-9 items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <GitMergeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  {live ? "Pending branches" : "Review and post"}
                </Link>
              )}
            </div>
          )}
          <p className="mt-2 px-2 text-xs text-muted-foreground" role="status">
            {writable
              ? live
                ? "This is the live network: your changes are posted straight to it."
                : "Edits here are proposals until someone posts the branch to the live network."
              : (why ?? "You can view the network here but not change it.")}
          </p>
        </PopoverContent>
      </Popover>
      {job && (
        <Link
          href={`/work-orders/${job.id}`}
          className="flex min-h-9 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:hidden"
        >
          <ClipboardListIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="font-mono text-xs">{job.code}</span>
          <span className="max-w-[10rem] truncate">{job.title}</span>
        </Link>
      )}
      {canPost && (
        <Link
          href={live ? "/map/reconcile" : `/map/reconcile/${encodeURIComponent(branch)}`}
          aria-label={live ? "Pending branches" : "Review and post this branch"}
          className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <GitMergeIcon className="size-4 text-muted-foreground" aria-hidden />
          <span className="max-lg:hidden">{live ? "Pending branches" : "Review and post"}</span>
        </Link>
      )}
    </div>
  );
}
