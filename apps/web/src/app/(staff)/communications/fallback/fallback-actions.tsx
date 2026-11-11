"use client";

import { DownloadIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { printListFileName } from "@/lib/communications-view";
import { printListAction } from "../actions";

/** N-04: the route's open entries as a CSV to print or hand to a technician. Downloading resolves nothing. */
export function PrintListButton({ route }: { route: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await printListAction(route);
          if (result.error !== null) return void toast.error(result.error);
          const url = URL.createObjectURL(new Blob([result.data.csv], { type: "text/csv;charset=utf-8" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = printListFileName(route, new Date().toISOString().slice(0, 10));
          link.click();
          URL.revokeObjectURL(url);
          toast.success(`${result.data.rows} row${result.data.rows === 1 ? "" : "s"} downloaded`);
        })
      }
    >
      <DownloadIcon />
      Download list (CSV)
    </Button>
  );
}
