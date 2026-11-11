"use client";

import { DownloadIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

type Loaded = { error: string; data?: undefined } | { error: null; data: { fileName: string; csv: string; rows: number } };

/** Saves a CSV the server built (error report, template, readiness, parallel run) through a Blob, as the report export does. */
export function DownloadButton({ label, load, variant = "outline", disabled }: { label: string; load: () => Promise<Loaded>; variant?: "outline" | "ghost" | "secondary"; disabled?: boolean }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant={variant}
      disabled={pending || disabled}
      onClick={() =>
        start(async () => {
          const result = await load();
          if (result.error !== null) return void toast.error(result.error);
          const url = URL.createObjectURL(new Blob([result.data.csv], { type: "text/csv;charset=utf-8" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = result.data.fileName;
          link.click();
          URL.revokeObjectURL(url);
        })
      }
    >
      <DownloadIcon />
      {label}
    </Button>
  );
}
