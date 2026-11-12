/*
 * Spreading a write-off or a penalty waiver over an account's open documents (D-05), pure. A credit note that cites
 * a document is what lowers that document's open amount (`openDocumentsSql`), so the amount is split oldest first
 * into one credit note per document; what no document explains (an imported opening balance, a transfer-in) goes
 * into one credit note that cites nothing. Money is bigint minor units.
 */

export interface OpenItem {
  documentId: string;
  /** What is still open on the document (positive). */
  open: bigint;
  /** The penalty charges still standing on the document (its penalty lines less credits already given): 0 when none. */
  penalty: bigint;
}

export interface Share {
  /** The document the credit note cites; null for the part no document explains. */
  documentId: string | null;
  amount: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const sum = (xs: readonly bigint[]) => xs.reduce((s, x) => s + x, 0n);
const reach = (i: OpenItem) => min(i.open, i.penalty > 0n ? i.penalty : 0n);

/** What a penalty waiver can reach: per document the lesser of its open amount and its penalty charges, never above the balance. */
export function waivable(items: readonly OpenItem[], balance: bigint): bigint {
  return min(sum(items.map(reach)), balance > 0n ? balance : 0n);
}

/**
 * Shares for a write-off of up to `amount`: never more than the balance owing. `items` come oldest first. When the
 * balance is smaller than the open documents (unallocated credit), the oldest documents are cleared first.
 */
export function planWriteOff(items: readonly OpenItem[], balance: bigint, amount: bigint): Share[] {
  let left = min(amount, balance > 0n ? balance : 0n);
  const shares: Share[] = [];
  for (const item of items) {
    if (left <= 0n) break;
    const take = min(item.open, left);
    if (take > 0n) shares.push({ documentId: item.documentId, amount: take });
    left -= take;
  }
  if (left > 0n) shares.push({ documentId: null, amount: left });
  return shares;
}

/** Shares for a penalty waiver of up to `amount`: penalty charges only, document by document, oldest first, no loose part. */
export function planPenaltyWaiver(items: readonly OpenItem[], balance: bigint, amount: bigint): Share[] {
  let left = min(amount, waivable(items, balance));
  const shares: Share[] = [];
  for (const item of items) {
    if (left <= 0n) break;
    const take = min(left, reach(item));
    if (take > 0n) shares.push({ documentId: item.documentId, amount: take });
    left -= take;
  }
  return shares;
}
