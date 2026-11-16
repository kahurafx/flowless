/*
 * Pure helpers for the bulk job screen (W-01, W-02): what the title defaults to, who the picker offers and how the
 * jobs would be split. The server decides everything (`workOrders.bulkPreview`, `createBulk`); this only shapes it.
 */

/** "Capture nodes in Kahawa West": the title the form starts with. */
export const defaultBulkTitle = (kindLabel: string, areaName: string | null) => (areaName ? `${kindLabel} in ${areaName}` : kindLabel);

export interface StaffOption {
  id: string;
  name: string;
}

/** Everyone who carries out jobs in the DMA, by name: the server's list of ids against the organization's people. */
export function staffOptions(eligibleUserIds: readonly string[], people: readonly StaffOption[]): StaffOption[] {
  const named = new Map(people.map((p) => [p.id, p.name]));
  return eligibleUserIds.map((id) => ({ id, name: named.get(id) ?? "A colleague" })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Add or remove an id, keeping the order they were picked in (parts are handed out in that order). */
export const toggleId = (ids: readonly string[], id: string): string[] => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

/** Keep only the chosen people the DMA still covers, after the DMA changed. */
export const stillEligible = (chosen: readonly string[], eligible: readonly string[]): string[] => chosen.filter((id) => eligible.includes(id));

/** One part per person, or one unassigned part: what the server will make. */
export function bulkSummary(assignees: number): { parts: number; jobs: number; text: string } {
  const parts = Math.max(1, assignees);
  const jobs = parts + 1;
  const text =
    assignees === 0
      ? "1 parent job and 1 part, unassigned: it waits in the pool for you to give it out."
      : `1 parent job and ${parts} ${parts === 1 ? "part" : "parts"}, one for each person you picked.`;
  return { parts, jobs, text };
}

/** The live DMAs a member may send a sweep to: all when unscoped, otherwise those in their scope (a scope's areas already include everything below them). */
export function dmasInScope<T extends { id: string; level: string; archivedAt: unknown }>(
  areas: readonly T[],
  scope: { kind: "all" } | { kind: "limited"; areaIds: readonly string[] },
): T[] {
  return areas.filter((a) => a.level === "dma" && !a.archivedAt && (scope.kind === "all" || scope.areaIds.includes(a.id)));
}
