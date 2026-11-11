import type { Transaction } from "@flowless/db";
import { rateEvent } from "@flowless/db/schema/portal";
import type { PortalRateKind } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, sql } from "drizzle-orm";
import { rateKey } from "./secrets";

/*
 * The portal's rate limits (NF-05). Counters are rows in the insert-only `portal.rate_event`, in the
 * tenant's own transaction, so the limit holds across web instances without Redis and the numbers are
 * part of the data you can inspect. Keys are keyed hashes: no phone number or address is stored.
 * Every limit counts a request whether or not the phone is known, so hitting one says nothing about who
 * is a customer. `addressGate` is the cheap in-process limit in front of the pre-tenant organization
 * lookup (per process; it only slows enumeration of organization codes, nothing depends on it).
 */

const HOUR_MS = 60 * 60 * 1000;

export async function countSince(tx: Transaction, kind: PortalRateKind, key: string, windowMs = HOUR_MS, now = new Date()): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(rateEvent)
    .where(and(eq(rateEvent.kind, kind), eq(rateEvent.keyHash, rateKey(key)), gt(rateEvent.createdAt, new Date(now.getTime() - windowMs))));
  return row?.n ?? 0;
}

export async function record(tx: Transaction, organizationId: string, kind: PortalRateKind, key: string): Promise<void> {
  await tx.insert(rateEvent).values({ organizationId, kind, keyHash: rateKey(key) });
}

/** Counts one event for `key`, or refuses with TOO_MANY_REQUESTS when `limit` per hour is already used. */
export async function consume(tx: Transaction, organizationId: string, kind: PortalRateKind, key: string, limit: number): Promise<void> {
  if ((await countSince(tx, kind, key)) >= limit) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many attempts. Try again later." });
  await record(tx, organizationId, kind, key);
}

const gates = new Map<string, { start: number; count: number }>();

/** At most `limit` calls a minute from one address, per process; throws TOO_MANY_REQUESTS. No address, no limit. */
export function addressGate(ip: string | null, limit = 120, now = Date.now()): void {
  if (!ip) return;
  const start = Math.floor(now / 60_000);
  const w = gates.get(ip);
  const current = w && w.start === start ? w : { start, count: 0 };
  current.count += 1;
  gates.set(ip, current);
  if (gates.size > 10_000) for (const [k, v] of gates) if (v.start !== start) gates.delete(k);
  if (current.count > limit) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many requests. Try again in a minute." });
}
