"use client";

import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { WalkingOrderPage } from "@/data/walking-order";
import { moveItem, moveToPosition, sameOrder } from "@/lib/portal-view";
import { saveWalkingOrderAction } from "./actions";

type Point = WalkingOrderPage["points"][number];

/**
 * Reorders the stops of a route with buttons and a typed position (keyboard and screen-reader friendly; no dragging). The
 * order is only sent on Save and takes effect for round snapshots taken afterwards.
 */
export function OrderEditor({ routeId, points, canEdit }: { routeId: string; points: Point[]; canEdit: boolean }) {
  const initial = points.map((p) => p.id);
  const [order, setOrder] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const byId = new Map(points.map((p) => [p.id, p]));
  const dirty = !sameOrder(order, saved);

  const apply = (next: string[], id: string) => {
    setOrder(next);
    setNote(`${byId.get(id)?.address ?? "Stop"} is now number ${next.indexOf(id) + 1} of ${next.length}.`);
  };

  return (
    <div className="grid gap-3">
      <p role="status" aria-live="polite" className="sr-only">
        {note}
      </p>
      <ol className="divide-y overflow-hidden rounded-xl border bg-card" aria-label="Stops in walking order">
        {order.map((id, i) => {
          const p = byId.get(id);
          if (!p) return null;
          return (
            <li key={id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
              <span className="w-8 text-right font-mono tabular-nums text-muted-foreground">{i + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{p.address}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {p.accountNumber ? `${p.accountNumber}${p.customerName ? ` · ${p.customerName}` : ""}` : "No account"}
                  {p.routeSequence === null && " · not sequenced yet"}
                </span>
              </span>
              {canEdit && (
                <span className="flex items-center gap-1">
                  <Button type="button" variant="outline" size="icon" aria-label={`Move ${p.address} up`} disabled={i === 0 || pending} onClick={() => apply(moveItem(order, i, i - 1), id)}>
                    <ArrowUpIcon />
                  </Button>
                  <Button type="button" variant="outline" size="icon" aria-label={`Move ${p.address} down`} disabled={i === order.length - 1 || pending} onClick={() => apply(moveItem(order, i, i + 1), id)}>
                    <ArrowDownIcon />
                  </Button>
                  <Input
                    aria-label={`Position of ${p.address}`}
                    inputMode="numeric"
                    className="w-16 text-center"
                    value={typed[id] ?? ""}
                    placeholder="No."
                    disabled={pending}
                    onChange={(e) => setTyped({ ...typed, [id]: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      const next = moveToPosition(order, i, typed[id] ?? "");
                      if (next) apply(next, id);
                      else setNote(`Type a position from 1 to ${order.length}.`);
                      setTyped({ ...typed, [id]: "" });
                    }}
                  />
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {canEdit && (
        <>
          <p className="text-xs text-muted-foreground">Type a position and press Enter to move a stop there. Nothing is saved until you choose Save order.</p>
          {error && (
            <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              disabled={!dirty || pending}
              onClick={() =>
                start(async () => {
                  const result = await saveWalkingOrderAction(routeId, order);
                  if (result.error !== null) {
                    setError(result.error);
                    return;
                  }
                  setError(null);
                  setSaved(order);
                  toast.success(`Walking order saved: ${result.data.changed} stop${result.data.changed === 1 ? "" : "s"} changed`);
                })
              }
            >
              Save order
            </Button>
            {dirty && (
              <Button type="button" variant="ghost" disabled={pending} onClick={() => setOrder(saved)}>
                Discard changes
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
