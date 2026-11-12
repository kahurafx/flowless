"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Re-renders the server page every few seconds while `active`, stopping after `maxSeconds` (the page then shows a
 * manual "check now" link). The state lives on the server, so a reload or a second device shows the same thing.
 */
export function AutoRefresh({ active, everySeconds = 4, maxSeconds = 180 }: { active: boolean; everySeconds?: number; maxSeconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > maxSeconds * 1000) clearInterval(timer);
      else router.refresh();
    }, everySeconds * 1000);
    return () => clearInterval(timer);
  }, [active, everySeconds, maxSeconds, router]);
  return null;
}
