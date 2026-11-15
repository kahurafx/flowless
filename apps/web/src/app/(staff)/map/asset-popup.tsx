"use client";

import { Button } from "@/components/ui/button";
import type { NodeDto } from "@/data/gis";
import { Inspect, Operate } from "./asset-panel";
import { CONDITION_HEX } from "./map-config";
import { popupSubtitle, type AssetActions, type AssetFacts } from "./map-view";

/**
 * The small card in a MapLibre popup (264 px, as in Majimap): name, type and condition, key facts, and
 * Details. The quick actions are the existing Inspect and Operate dialogs, shown only where
 * `assetActions` allows them; nothing here writes by itself.
 */
export function AssetPopup({
  facts,
  actions,
  assetId,
  node,
  branch,
  jobId,
  onDetails,
  onEscape,
}: {
  facts: AssetFacts;
  actions: AssetActions;
  assetId: string;
  node: NodeDto | null;
  branch: string;
  jobId?: string;
  onDetails: () => void;
  onEscape: () => void;
}) {
  return (
    <div
      role="group"
      aria-label={`${facts.title}, ${popupSubtitle(facts)}`}
      className="w-[264px]"
      onKeyDown={(e) => {
        // A dialog opened from here is a portal child: its Escape closes the dialog, not the popup.
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) onEscape();
      }}
    >
      {/* The right padding keeps the name clear of the popup's close button. */}
      <div className="flex flex-col gap-1 px-3.5 pt-3 pr-10 pb-2.5">
        <p className="text-sm leading-tight font-semibold tracking-tight break-words">{facts.title}</p>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{facts.subtitle}</span>
          {facts.condition && (
            <>
              <span aria-hidden>·</span>
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                <span className="size-2 rounded-full" style={{ background: CONDITION_HEX[facts.condition] }} aria-hidden />
                {facts.condition[0]!.toUpperCase() + facts.condition.slice(1)}
              </span>
            </>
          )}
        </p>
      </div>
      {facts.rows.length > 0 && (
        <dl className="flex flex-col gap-1 border-t border-border px-3.5 py-2.5 text-xs">
          {facts.rows.map((r) => (
            <div key={r.label} className="flex justify-between gap-3">
              <dt className="text-muted-foreground">{r.label}</dt>
              <dd className="font-medium">{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="flex flex-wrap gap-1.5 border-t border-border p-2">
        {actions.inspect && facts.condition && <Inspect assetId={assetId} current={facts.condition} branch={branch} jobId={jobId} className="h-8 flex-1 text-xs" />}
        {actions.operate && node && <Operate valve={node} branch={branch} jobId={jobId} className="h-8 flex-1 text-xs" />}
        <Button size="sm" className="h-8 w-full text-xs" onClick={onDetails}>
          Details
        </Button>
      </div>
    </div>
  );
}
