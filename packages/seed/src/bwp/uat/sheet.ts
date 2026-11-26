/*
 * The tester's cheat sheet: which real record serves which UAT scenario. It holds account numbers from the
 * balances file, so it is written only into the gitignored data/bwp folder. Never a name; made-up phones only
 * here, never on stdout. Pure: the caller writes the file.
 */

export interface SheetRow {
  /** UAT scenario id, "U-500". */
  id: string;
  signIn: string;
  records: string;
}

export function createSheet() {
  const rows: SheetRow[] = [];
  return {
    add(ids: string | readonly string[], signIn: string, records: string): void {
      for (const id of typeof ids === "string" ? [ids] : ids) rows.push({ id, signIn, records });
    },
    rows: (): readonly SheetRow[] => rows,
  };
}
export type Sheet = ReturnType<typeof createSheet>;

const order = (id: string): number => Number(id.replace(/\D/g, ""));
const cell = (text: string): string => text.replaceAll("|", "/").replaceAll("\n", " ");

export function renderSheet(rows: readonly SheetRow[]): string {
  const sorted = [...rows].sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id));
  return [
    "# BWP UAT records (written by `pnpm db:seed:bwp`; gitignored, holds real account numbers)",
    "",
    "Password for every sign-in: see packages/seed/CLAUDE.md. A record is what the seed prepared; once a tester acts on it, it moves on.",
    "",
    "| UAT | Sign in as | Account or record |",
    "| --- | --- | --- |",
    ...sorted.map((r) => `| ${r.id} | ${cell(r.signIn)} | ${cell(r.records)} |`),
    "",
  ].join("\n");
}
