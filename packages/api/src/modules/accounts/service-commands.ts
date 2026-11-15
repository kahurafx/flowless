import type { Transaction } from "@flowless/db";
import { account, accountCommand } from "@flowless/db/schema/accounts";
import { and, asc, eq, gt, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { createHash } from "node:crypto";
import { accountVisible, type Viewer } from "./access";

/*
 * Published for Collections' month-open review of disconnections (B-12): the service-status commands (disconnect
 * and reconnect) of the account command log, in a time window, scoped to the viewer (K-03). Read only. The
 * command id is the disconnection event id on every Billing path, so it is the key into Billing's final bill facts.
 */

export type ServiceCommandKind = "disconnect_service" | "reconnect_service";

export interface ServiceCommandFact {
  /** The command id: the disconnection or reconnection event id. */
  id: string;
  accountId: string;
  kind: ServiceCommandKind;
  occurredAt: Date;
  actorUserId: string | null;
  source: string;
  reason: string;
  reasonCode: string | null;
}

export interface ServiceCommandFilter {
  /** Inclusive start instant. */
  from: Date;
  /** Exclusive end instant; omit for open ended. */
  to?: Date | undefined;
  kinds?: readonly ServiceCommandKind[] | undefined;
  accountIds?: readonly string[] | undefined;
  /** Keyset position (occurredAt, id) after which to continue. */
  after?: { occurredAt: Date; id: string } | null | undefined;
  limit: number;
}

/** Commands in time order (oldest first), a page at a time. */
export async function serviceCommandsBetween(tx: Transaction, viewer: Viewer, f: ServiceCommandFilter): Promise<ServiceCommandFact[]> {
  if (f.accountIds && f.accountIds.length === 0) return [];
  const kinds = f.kinds?.length ? [...f.kinds] : (["disconnect_service", "reconnect_service"] as ServiceCommandKind[]);
  const visible = accountVisible(viewer);
  // Cursors travel as JavaScript dates (milliseconds); compare and order at the same precision so a row is never repeated.
  const at = sql`date_trunc('milliseconds', ${accountCommand.occurredAt})`;
  const conditions: (SQL | undefined)[] = [
    gte(accountCommand.occurredAt, f.from),
    f.to ? lt(accountCommand.occurredAt, f.to) : undefined,
    inArray(accountCommand.kind, kinds),
    f.accountIds ? inArray(accountCommand.accountId, [...f.accountIds]) : undefined,
    f.after ? or(sql`${at} > ${f.after.occurredAt.toISOString()}::timestamptz`, and(sql`${at} = ${f.after.occurredAt.toISOString()}::timestamptz`, gt(accountCommand.id, f.after.id))) : undefined,
  ];
  const base = tx
    .select({
      id: accountCommand.id,
      accountId: accountCommand.accountId,
      kind: accountCommand.kind,
      occurredAt: accountCommand.occurredAt,
      actorUserId: accountCommand.actorUserId,
      source: accountCommand.source,
      reason: accountCommand.reason,
      reasonCode: accountCommand.reasonCode,
    })
    .from(accountCommand);
  const scoped = visible ? base.innerJoin(account, and(eq(account.organizationId, accountCommand.organizationId), eq(account.id, accountCommand.accountId))) : base;
  const rows = await scoped
    .where(and(...conditions, visible))
    .orderBy(asc(at), asc(accountCommand.id))
    .limit(f.limit);
  return rows.map((r) => ({ ...r, kind: r.kind as ServiceCommandKind }));
}

/** The id the service-job consumer gives the status command of a completed disconnection or reconnection work order. */
export function serviceJobCommandId(workOrderId: string): string {
  const h = createHash("sha256").update(`service-job:${workOrderId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
