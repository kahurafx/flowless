"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** R-02: the volume of water the office assesses was taken, in cubic metres. Optional here; the water balance counts unauthorised consumption as a volume only when every case in the DMA has one. */
export function AssessedUnitsField({ value, onChange, id = "case-units" }: { value: string; onChange: (v: string) => void; id?: string }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>Assessed units, m³ (optional)</Label>
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} inputMode="decimal" className="w-44" aria-describedby={`${id}-hint`} />
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        The water you assess was taken, for the NRW balance. Leave it empty if you cannot say yet; the case is then only counted there, and a later evidence note can add the figure.
      </p>
    </div>
  );
}
