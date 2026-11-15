"use client";

import { CalculatorIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { computeBalanceAction } from "./actions";

/** Computes this DMA's balance now (needs `nrw:run`; the page only shows it to members who hold it). */
export function RunNowButton({ dmaId, dmaName, label = "Run now", variant = "outline" }: { dmaId: string; dmaName: string; label?: string; variant?: "outline" | "default" | "ghost" }) {
  const [pending, start] = useTransition();
  return (
    <Button
      type="button"
      variant={variant}
      disabled={pending}
      aria-label={`${label} for ${dmaName}`}
      onClick={() =>
        start(async () => {
          const result = await computeBalanceAction(dmaId);
          if (result.error !== null) return void toast.error(result.error);
          toast.success(result.data.message);
        })
      }
    >
      <CalculatorIcon />
      {pending ? "Computing" : label}
    </Button>
  );
}
