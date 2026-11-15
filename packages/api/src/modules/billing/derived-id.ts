import { createHash } from "node:crypto";

/** A stable uuid from a seed (an event id), for ids that a retry must derive again. */
export function derivedId(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
