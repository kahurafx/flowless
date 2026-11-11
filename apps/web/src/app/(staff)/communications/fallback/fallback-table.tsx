"use client";

import { CheckCheckIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWhen } from "@/lib/dates";
import { FALLBACK_ROUTE_LABELS, PURPOSE_LABELS, ageInDays, fallbackReasonLabel } from "@/lib/communications-view";
import { resolveFallbackAction } from "../actions";

export interface FallbackRow {
  id: string;
  purpose: string;
  reason: string;
  route: string;
  detail: string;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  messageId: string | null;
}

/** N-04: the queue with row selection; "Mark handled" takes a note of what was done. */
export function FallbackTable({ rows, canResolve, locale, timeZone, nowIso }: { rows: FallbackRow[]; canResolve: boolean; locale: string; timeZone: string; nowIso: string }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [resolution, setResolution] = useState("");
  const open = rows.filter((r) => !r.resolvedAt);
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const now = new Date(nowIso);
  return (
    <>
      {canResolve && open.length > 0 && (
        <div className="mb-3 flex items-center gap-3">
          <ActionDialog
            label={`Mark handled (${chosen.length})`}
            icon={<CheckCheckIcon />}
            variant="outline"
            title="Mark entries handled"
            description="Say how the customers were reached instead, for example printed and delivered, or told by the technician."
            submitLabel="Mark handled"
            success="Entries marked handled"
            canSubmit={chosen.length > 0 && resolution.trim() !== ""}
            onOpen={() => setResolution("")}
            onSubmit={async () => {
              const result = await resolveFallbackAction({ ids: chosen, resolution });
              if (result.error === null) setChosen([]);
              return { error: result.error };
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="fb-resolution">How it was handled</Label>
              <Input id="fb-resolution" value={resolution} onChange={(e) => setResolution(e.target.value)} maxLength={300} />
            </div>
          </ActionDialog>
          <button type="button" className="text-sm text-primary hover:underline" onClick={() => setChosen(chosen.length === open.length ? [] : open.map((r) => r.id))}>
            {chosen.length === open.length ? "Clear selection" : "Select all open"}
          </button>
        </div>
      )}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {canResolve && <TableHead className="w-10" />}
              <TableHead>Notice</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Goes to</TableHead>
              <TableHead>Detail</TableHead>
              <TableHead>Queued</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={canResolve ? 6 : 5} className="h-24 text-center text-muted-foreground">
                  Nothing waiting.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => {
                const days = ageInDays(r.createdAt, now);
                return (
                  <TableRow key={r.id}>
                    {canResolve && (
                      <TableCell>{!r.resolvedAt && <Checkbox aria-label="Select entry" checked={chosen.includes(r.id)} onCheckedChange={() => toggle(r.id)} />}</TableCell>
                    )}
                    <TableCell>{PURPOSE_LABELS[r.purpose as keyof typeof PURPOSE_LABELS] ?? r.purpose}</TableCell>
                    <TableCell>
                      {r.messageId ? (
                        <Link href={`/communications/${r.messageId}`} className="text-primary hover:underline">
                          {fallbackReasonLabel(r.reason)}
                        </Link>
                      ) : (
                        fallbackReasonLabel(r.reason)
                      )}
                    </TableCell>
                    <TableCell>{FALLBACK_ROUTE_LABELS[r.route as keyof typeof FALLBACK_ROUTE_LABELS] ?? r.route}</TableCell>
                    <TableCell className="max-w-72 truncate text-muted-foreground">{r.detail}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {r.resolvedAt ? <Badge variant="success">Handled: {r.resolution}</Badge> : <span className={days >= 7 ? "text-destructive" : "text-muted-foreground"}>{formatWhen(r.createdAt, locale, timeZone)}, {days} day{days === 1 ? "" : "s"}</span>}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
