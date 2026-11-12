"use client";

import { useRef } from "react";

/**
 * One id per attempt, minted in the browser at the first submit and kept for retries (so a double tap or a
 * refused-then-corrected form replays instead of acting twice). A random value cannot be rendered on the
 * server, and an effect would only copy it into state, so the hidden field is filled in the submit event,
 * just before the form is read. `renew` asks for a new id once the server says this one was spent on
 * other facts.
 */
export function useAttemptKey(field: string) {
  const key = useRef<string | null>(null);
  return (form: HTMLFormElement, renew = false) => {
    if (renew) key.current = null;
    key.current ??= crypto.randomUUID();
    const input = form.elements.namedItem(field);
    if (input instanceof HTMLInputElement) input.value = key.current;
  };
}
