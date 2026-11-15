"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { restoreAsset } from "./actions";
import type { DeletedAsset } from "./map-modes";

/**
 * The popup for a deleted asset: what it was, when it was deleted, and that it takes no part in traces or
 * reports. Restore is offered only where `restoreAvailability` allows; otherwise the reason is stated.
 * Restoring refreshes the map data (`runAction`), so the asset moves from this view back to the live network.
 */
export function DeletedPopup({
  asset,
  when,
  restore,
  onRestored,
  onEscape,
}: {
  asset: DeletedAsset;
  when: string;
  restore: { available: boolean; reason: string | null };
  onRestored: () => void;
  onEscape: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const result = await restoreAsset({ kind: asset.kind, id: asset.id });
      if (result.error === null) {
        toast.success(`${asset.title} restored`);
        onRestored();
      } else toast.error(result.error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      role="group"
      aria-label={`${asset.title}, deleted ${asset.subtitle}`}
      className="w-[264px]"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) onEscape();
      }}
    >
      <div className="flex flex-col gap-1 px-3.5 pt-3 pr-10 pb-2.5">
        <p className="text-sm leading-tight font-semibold tracking-tight break-words">{asset.title}</p>
        <p className="text-xs text-muted-foreground">{asset.subtitle} · Deleted</p>
      </div>
      <div className="flex flex-col gap-1 border-t border-border px-3.5 py-2.5 text-xs">
        <p>
          <span className="text-muted-foreground">Deleted </span>
          <span className="font-medium">{when}</span>
        </p>
        <p className="text-muted-foreground">Not part of traces or reports.</p>
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border p-2">
        {restore.available ? (
          <Button size="sm" className="h-8 w-full text-xs" disabled={busy} onClick={run}>
            {busy ? "Restoring…" : "Restore"}
          </Button>
        ) : (
          restore.reason && <p className="px-1.5 py-1 text-xs text-muted-foreground">{restore.reason}</p>
        )}
      </div>
    </div>
  );
}
