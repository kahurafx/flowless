"use client";

import { RadarIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { scanBaselineAction } from "../actions";

/** Q-08: finds active metered accounts with no trusted last reading. Safe to run again: an account already held is not raised twice. */
export function ScanButton() {
  const [pending, start] = useTransition();
  return (
    <Button
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await scanBaselineAction();
          if (result.error !== null) return void toast.error(result.error);
          const s = result.data;
          if (!s.metering) return void toast.error("Metering is not licensed, so there are no meters to scan");
          toast.success(`${s.held} held (${s.raised} new), ${s.resolved} released`);
        })
      }
    >
      <RadarIcon />
      {pending ? "Scanning..." : "Scan now"}
    </Button>
  );
}
