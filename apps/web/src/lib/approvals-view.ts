/** The fields of an approval row the list's search and filters read. */
interface Row {
  kind: string;
  kindLabel: string;
  title: string;
  requester: string;
  reasonLabel?: string | null | undefined;
  note?: string | null | undefined;
}

export interface ApprovalListParams {
  q?: string | undefined;
  /** An approval kind, such as `accounts.write_off`. */
  kind?: string | undefined;
  /** The module part of a kind, such as `accounts`. */
  module?: string | undefined;
  /** An offset into the filtered list, as text. */
  after?: string | undefined;
}

/** The module an approval kind belongs to (the part before the first dot). */
export const moduleOfKind = (kind: string) => kind.split(".")[0] ?? kind;

/** Rows matching the search (title, kind, requester, reason, note) and the kind and module filters. Pure, tested. */
export function filterApprovals<T extends Row>(rows: readonly T[], params: Pick<ApprovalListParams, "q" | "kind" | "module">): T[] {
  const q = params.q?.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (!params.kind || r.kind === params.kind) &&
      (!params.module || moduleOfKind(r.kind) === params.module) &&
      (!q || [r.title, r.kindLabel, r.requester, r.reasonLabel, r.note].some((t) => t?.toLowerCase().includes(q))),
  );
}

