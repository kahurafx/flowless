"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveToleranceAction } from "../actions";

/** Q-10: the month to compare. The URL carries the choice, so a view can be shared. */
export function PeriodPicker({ periods, value }: { periods: { period: string; rows: number }[]; value: string | undefined }) {
  const router = useRouter();
  return <FieldSelect value={value ?? ""} onChange={(v) => v && router.replace(`/migration/parallel-run?period=${v}`)} options={periods.map((p) => ({ value: p.period, label: `${p.period} (${p.rows} account${p.rows === 1 ? "" : "s"})` }))} placeholder="Choose a month" className="w-auto min-w-56" />;
}

/** How close two figures must be to count as matching: an amount in minor units or a share in basis points, whichever is larger; and the rounding limit. */
export function ToleranceForm({ version, value }: { version: number; value: { toleranceMinor: string; toleranceBp: number; roundingMinor: string } }) {
  const [minor, setMinor] = useState(value.toleranceMinor);
  const [bp, setBp] = useState(String(value.toleranceBp));
  const [rounding, setRounding] = useState(value.roundingMinor);
  const [reason, setReason] = useState("");
  const [pending, start] = useTransition();
  return (
    <form
      className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const result = await saveToleranceAction({ expectedVersion: version, toleranceMinor: minor, toleranceBp: bp, roundingMinor: rounding, reason });
          if (result.error !== null) return void toast.error(result.error);
          toast.success("Tolerance saved as a new version");
          setReason("");
        });
      }}
    >
      <div className="grid gap-1">
        <Label htmlFor="tol-minor">Amount tolerance (minor units)</Label>
        <Input id="tol-minor" value={minor} onChange={(e) => setMinor(e.target.value)} inputMode="numeric" className="tabular" />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="tol-bp">Share tolerance (basis points)</Label>
        <Input id="tol-bp" value={bp} onChange={(e) => setBp(e.target.value)} inputMode="numeric" className="tabular" />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="tol-round">Rounding limit (minor units)</Label>
        <Input id="tol-round" value={rounding} onChange={(e) => setRounding(e.target.value)} inputMode="numeric" className="tabular" />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="tol-reason">Reason (optional)</Label>
        <Input id="tol-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </div>
      <p className="text-xs text-muted-foreground sm:col-span-3">A difference is within tolerance when it is up to the amount, or up to the share of the legacy figure (50 basis points is 0.5 %). With equal units, a difference up to the rounding limit is called rounding.</p>
      <div className="flex justify-end">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving..." : "Save"}
        </Button>
      </div>
    </form>
  );
}
