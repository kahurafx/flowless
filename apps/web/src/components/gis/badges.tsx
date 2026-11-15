import type { AssetCondition } from "@flowless/shared-types";
import { CONDITION_HEX, conditionLabel } from "@/app/(staff)/map/map-config";

/** Condition as a dot and its word (never colour alone, NF-42). */
export function ConditionMark({ value }: { value: AssetCondition }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="size-2.5 shrink-0 rounded-full" style={{ background: CONDITION_HEX[value] }} aria-hidden />
      {conditionLabel[value]}
    </span>
  );
}

/** A DMA's map colour next to its name. */
export function DmaSwatch({ color }: { color: string }) {
  return <span className="inline-block size-3 shrink-0 rounded-sm border border-border" style={{ background: color }} aria-hidden />;
}
