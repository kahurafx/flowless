import { exception, type Transaction } from "@flowless/db";
import type { ExceptionSubjectKind, ExceptionType, ModuleKey, Scope } from "@flowless/shared-types";
import { and, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { isForeignKeyViolation } from "./pg-errors";

export interface RaiseException {
  type: ExceptionType;
  source: ModuleKey | "kernel";
  title: string;
  detail?: string;
  subject: { kind: ExceptionSubjectKind; ref: string };
  /** Where it belongs, so scoped members see it (K-03). */
  areaId?: string | null;
  routeId?: string | null;
  /** Who should act (NF-24). Unassigned when null or no longer a member. */
  ownerUserId?: string | null;
  /** One open exception per key: raising again counts an occurrence instead. */
  dedupeKey?: string;
}

/**
 * Puts a problem in the exception queue (X-02, NF-24) inside the caller's tenant
 * transaction. With a `dedupeKey`, an open exception for the same key is updated
 * (occurrences, last seen, detail) rather than duplicated.
 */
export async function raiseException(tx: Transaction, organizationId: string, input: RaiseException): Promise<{ id: string }> {
  const insert = (ownerUserId: string | null) =>
    // A savepoint, so an owner who left (foreign key) does not abort the caller's transaction.
    tx.transaction(async (sp) => {
      const values = {
        organizationId,
        type: input.type,
        source: input.source,
        title: input.title,
        detail: input.detail ?? "",
        subjectKind: input.subject.kind,
        subjectRef: input.subject.ref,
        areaId: input.areaId ?? null,
        routeId: input.routeId ?? null,
        ownerUserId,
        dedupeKey: input.dedupeKey ?? null,
      };
      const query = sp.insert(exception).values(values);
      const [row] = input.dedupeKey
        ? await query
            .onConflictDoUpdate({
              target: [exception.organizationId, exception.dedupeKey],
              targetWhere: sql`${exception.status} <> 'resolved'`,
              set: { occurrences: sql`${exception.occurrences} + 1`, lastSeenAt: sql`now()`, detail: values.detail },
            })
            .returning({ id: exception.id })
        : await query.returning({ id: exception.id });
      return row!;
    });

  try {
    return await insert(input.ownerUserId ?? null);
  } catch (error) {
    if (input.ownerUserId && isForeignKeyViolation(error)) return insert(null);
    throw error;
  }
}

/** Owner, status and raise time of the open exceptions with these dedupe keys (NF-24: age and owner), by key. */
export async function openExceptionsByKey(
  tx: Transaction,
  keys: readonly string[],
): Promise<Map<string, { id: string; ownerUserId: string | null; status: string; raisedAt: Date }>> {
  if (keys.length === 0) return new Map();
  const rows = await tx
    .select({ key: exception.dedupeKey, id: exception.id, ownerUserId: exception.ownerUserId, status: exception.status, raisedAt: exception.raisedAt })
    .from(exception)
    .where(and(ne(exception.status, "resolved"), inArray(exception.dedupeKey, [...keys])));
  return new Map(rows.flatMap((r) => (r.key ? [[r.key, { id: r.id, ownerUserId: r.ownerUserId, status: r.status, raisedAt: r.raisedAt }] as const] : [])));
}

/** Limited members see exceptions placed in their areas or routes (K-03); unplaced ones are organization-wide. */
export function exceptionInScope(scope: Scope): SQL | undefined {
  if (scope.kind === "all") return undefined;
  const areas = [...scope.areaIds];
  const routes = [...scope.routeIds];
  return or(
    areas.length ? inArray(exception.areaId, areas) : undefined,
    routes.length ? inArray(exception.routeId, routes) : undefined,
  ) ?? sql`false`;
}

/** The id of the open exception for `dedupeKey` when this scope sees it (the caller has checked `exceptions:read`). */
export async function visibleOpenExceptionId(tx: Transaction, scope: Scope, dedupeKey: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: exception.id })
    .from(exception)
    .where(and(eq(exception.dedupeKey, dedupeKey), ne(exception.status, "resolved"), exceptionInScope(scope)));
  return row?.id ?? null;
}

/** Resolves the open exception for `dedupeKey`, if any: the problem went away by itself. */
export async function resolveByDedupeKey(tx: Transaction, dedupeKey: string, note: string): Promise<void> {
  await tx
    .update(exception)
    .set({ status: "resolved", resolvedAt: new Date(), resolutionNote: note })
    .where(and(eq(exception.dedupeKey, dedupeKey), ne(exception.status, "resolved")));
}

/** Gives the open exception with this dedupe key an owner (null: back to the team queue), when the owner is a member; otherwise leaves it. */
export async function assignByDedupeKey(tx: Transaction, dedupeKey: string, ownerUserId: string | null): Promise<void> {
  try {
    await tx.transaction((sp) => sp.update(exception).set({ ownerUserId }).where(and(eq(exception.dedupeKey, dedupeKey), ne(exception.status, "resolved"))));
  } catch (error) {
    if (!isForeignKeyViolation(error)) throw error;
  }
}

/**
 * The dedupe keys of open exceptions that start with `prefix`: lets a sweep raise only what is
 * not already in the queue (raising again would count another occurrence every pass) and
 * resolve what has gone away.
 */
export async function openDedupeKeys(tx: Transaction, prefix: string): Promise<Set<string>> {
  const rows = await tx
    .select({ key: exception.dedupeKey })
    .from(exception)
    .where(and(ne(exception.status, "resolved"), sql`${exception.dedupeKey} like ${`${prefix.replace(/[\\%_]/g, "\\$&")}%`}`));
  return new Set(rows.flatMap((r) => (r.key ? [r.key] : [])));
}
