/** Complaints whose reference, customer name or account number contains the search text. */
export function filterComplaints<T extends { reference: string; customerName: string | null }>(rows: readonly T[], q: string | undefined, accountNumber: (row: T) => string | undefined): T[] {
  const needle = q?.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter((r) => [r.reference, r.customerName, accountNumber(r)].some((t) => t?.toLowerCase().includes(needle)));
}

/** Newest first (the default) or oldest first, by age. */
export function sortComplaints<T extends { ageHours: number }>(rows: readonly T[], order: "newest" | "oldest"): T[] {
  return [...rows].sort((a, b) => (order === "newest" ? a.ageHours - b.ageHours : b.ageHours - a.ageHours));
}

