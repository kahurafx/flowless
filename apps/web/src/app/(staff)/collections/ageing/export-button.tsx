"use client";

import { DownloadIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { exportAgeingAction } from "./actions";

/** Downloads the whole ageing (every group, not just this page) as CSV, saved through a Blob as the report export is. */
export function ExportButton({ groupBy, asOf }: { groupBy: string; asOf: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      type="button"
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await exportAgeingAction({ groupBy, asOf });
          if (result.error !== null) return void toast.error(result.error);
          const url = URL.createObjectURL(new Blob([result.data.csv], { type: "text/csv;charset=utf-8" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = result.data.filename;
          link.click();
          URL.revokeObjectURL(url);
        })
      }
    >
      <DownloadIcon />
      Download CSV
    </Button>
  );
}
