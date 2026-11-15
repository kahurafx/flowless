import type { Transaction } from "@flowless/db";
import { account, accountCommand } from "@flowless/db/schema/accounts";
import type { CommercialStatus, ServiceState } from "@flowless/shared-types";
import { asc, eq, sql } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { statusRulesSetting } from "./settings";
import { chargesApplying } from "./status-rules";

/*
 * Published read for Billing (C-04, B-12): in which calendar months an account was in a status in which the organization bills.
 * Derived on every call from the account's own command log (`account_command`, append-only, the history of its status) and the
 * organization's status rules, never stored. A month counts when the account was in a billing status at ANY instant of it, in the
 * organization's time zone, so an activation in mid-month bills that month. "Billing status" is the C-04 rule: the status table
 * says consumption is billed (by default only ACTIVE and CONNECTED); before activation (NEW, PENDING_PAYMENT), dormant,
 * disconnected and terminated stretches do not count unless the organization's table says so. Time before the account was opened
 * counts as nothing. The final bill uses this to charge standing only for the months the account was active.
 */

export interface StatusState {
  commercial: CommercialStatus;
  service: ServiceState;
}

/** A stretch of time in one state; `to` is exclusive and `Infinity` for the current one. */
export interface StatusSegment extends StatusState {
  from: number;
  to: number;
}

export interface LoggedCommand extends StatusState {
  at: Date;
  /** The state before the command. */
  before: StatusState;
}

/** The account's states over time: before the first command the state it had then, after each command the state it moved to. Pure. */
export function statusSegments(openedAt: Date, current: StatusState, commands: readonly LoggedCommand[]): StatusSegment[] {
  const sorted = [...commands].sort((a, b) => a.at.getTime() - b.at.getTime());
  const out: StatusSegment[] = [];
  let from = openedAt.getTime();
  let state: StatusState = sorted[0]?.before ?? current;
  for (const c of sorted) {
    const at = Math.max(c.at.getTime(), from);
    if (at > from) out.push({ ...state, from, to: at });
    from = at;
    state = { commercial: c.commercial, service: c.service };
  }
  out.push({ ...state, from, to: Number.POSITIVE_INFINITY });
  return out;
}

/** The months (yyyy-mm) with any instant inside a segment for which `bills` is true; `bounds` are each month's start and exclusive end. Pure. */
export function monthsBilling(segments: readonly StatusSegment[], bounds: readonly { month: string; start: number; end: number }[], bills: (state: StatusState) => boolean): Set<string> {
  const out = new Set<string>();
  for (const b of bounds) if (segments.some((s) => bills(s) && s.from < b.end && s.to > b.start)) out.add(b.month);
  return out;
}

/**
 * Which of `months` (yyyy-mm) the account was in a billing status in. Null when this organization has no such account (the caller
 * then treats it as billable, like every other Accounts read Billing makes on opaque ids).
 */
export async function billingMonthsOf(tx: Transaction, accountId: string, months: readonly string[], timeZone: string): Promise<Set<string> | null> {
  const [row] = await tx.select({ openedAt: account.openedAt, commercial: account.commercialStatus, service: account.serviceStatus }).from(account).where(eq(account.id, accountId));
  if (!row) return null;
  if (months.length === 0) return new Set();
  const commands = await tx
    .select({ at: accountCommand.occurredAt, fromCommercial: accountCommand.fromCommercialStatus, fromService: accountCommand.fromServiceStatus, toCommercial: accountCommand.toCommercialStatus, toService: accountCommand.toServiceStatus })
    .from(accountCommand)
    .where(eq(accountCommand.accountId, accountId))
    .orderBy(asc(accountCommand.occurredAt), asc(accountCommand.id));
  const segments = statusSegments(
    row.openedAt,
    { commercial: row.commercial, service: row.service },
    commands.map((c) => ({ at: c.at, before: { commercial: c.fromCommercial, service: c.fromService }, commercial: c.toCommercial, service: c.toService })),
  );
  const rules = (await readSetting(tx, statusRulesSetting)).value;
  // Month boundaries are midnights in the organization's zone, worked out by the database.
  const list = [...new Set(months)];
  const rows = await tx.execute<{ month: string; s: string; e: string }>(sql`
    select m as month,
           extract(epoch from ((m || '-01')::date::timestamp at time zone ${timeZone}))::text as s,
           extract(epoch from (((m || '-01')::date + interval '1 month')::timestamp at time zone ${timeZone}))::text as e
      from jsonb_array_elements_text(${JSON.stringify(list)}::jsonb) as m`);
  const bounds = rows.map((r) => ({ month: r.month, start: Number(r.s) * 1000, end: Number(r.e) * 1000 }));
  return monthsBilling(segments, bounds, (s) => chargesApplying(rules, s.commercial, s.service).billsConsumption);
}
