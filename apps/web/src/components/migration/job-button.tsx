"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/** Re-renders the page's server data every few seconds while `active` (a worker job is running), for at most `maxSeconds`. */
export function AutoRefresh({ active, everyMs = 2500, maxSeconds = 600 }: { active: boolean; everyMs?: number; maxSeconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > maxSeconds * 1000) return clearInterval(timer);
      router.refresh();
    }, everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs, maxSeconds, router]);
  return null;
}

/**
 * A button for a step the worker finishes (read the files, validate, commit): the action only queues the job, so
 * after it works the page keeps refreshing until the batch moves on (this button goes away with the old state).
 */
export function JobButton({ label, busyLabel, success, run, variant = "default", icon, disabled }: { label: string; busyLabel: string; success: string; run: () => Promise<{ error: string | null }>; variant?: "default" | "outline" | "secondary"; icon?: React.ReactNode; disabled?: boolean }) {
  const [pending, start] = useTransition();
  const [queued, setQueued] = useState(false);
  return (
    <>
      <AutoRefresh active={queued} />
      <Button
        variant={variant}
        disabled={pending || queued || disabled}
        onClick={() =>
          start(async () => {
            const result = await run();
            if (result.error) return void toast.error(result.error);
            toast.success(success);
            setQueued(true);
          })
        }
      >
        {icon}
        {pending || queued ? busyLabel : label}
      </Button>
    </>
  );
}
