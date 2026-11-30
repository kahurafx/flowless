import { workOrder, workOrderAsset } from "@flowless/db/schema/work-orders";
import { workLevel, type WorkPriority } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import type { UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import type { WorkRegistry } from "../../kernel/work";
import { workOrderCreated } from "./events";
import { noticeAssignment } from "./notices";
import { effectivePolicy, kindPolicySetting } from "./policy";
import { DEFAULT_DUE_DAYS, newId, nextCode, recordEvent } from "./store";

/*
 * The published way for another module to raise a job (D-03). The caller has already decided that the person may
 * ask for it (Collections checks `collections:manage`); this checks that Work Orders is licensed and offers the
 * kind, that the asset exists, and is idempotent on `id`: asking again returns the job that already exists.
 * Review and SLA follow the kind and the organization's kind policy, as for a job raised by the office. A new job
 * with an assignee tells that person (`notices.ts`) unless they are raising it themselves; a repeat tells nobody.
 */

export interface RaiseWorkOrder {
  /** Derive it from what is being asked, so a repeat finds the same job. */
  id: string;
  kind: string;
  title: string;
  description?: string;
  /** The primary asset's id (a service point for the disconnection kinds). */
  assetId: string;
  source: string;
  priority?: WorkPriority;
  assigneeId?: string | null;
  areaId?: string | null;
  routeId?: string | null;
  dueAt?: Date;
}

export async function raiseWorkOrder(env: UserActionEnv, work: WorkRegistry, input: RaiseWorkOrder): Promise<{ id: string; code: string; replayed: boolean }> {
  const { tx } = env;
  const licensed = await loadEntitlements(tx);
  const level = workLevel(licensed);
  const kind = work.getWorkKind(input.kind);
  if (level !== "full" || !kind || !work.availableKinds(licensed, level).some((k) => k.key === kind.key)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Work Orders is not licensed for this organization, or does not offer that kind of job" });
  }
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`work_order_create:${input.id}`}, 0))`);
  const [existing] = await tx.select({ id: workOrder.id, code: workOrder.code }).from(workOrder).where(eq(workOrder.id, input.id)).limit(1);
  if (existing) return { ...existing, replayed: true };

  const refs = await work.resolveAssets(tx, [input.assetId], licensed);
  const primary = refs.get(input.assetId);
  if (!primary) throw new TRPCError({ code: "BAD_REQUEST", message: "That asset doesn't exist in this organization" });
  const policy = effectivePolicy(kind, (await readSetting(tx, kindPolicySetting)).value);
  const priority = input.priority ?? kind.defaultPriority ?? "normal";
  const now = new Date();
  const dueAt = input.dueAt ?? new Date(now.getTime() + (policy.slaHours ? policy.slaHours * 3_600_000 : DEFAULT_DUE_DAYS * 86_400_000));
  const code = await nextCode({ tx, organizationId: env.organizationId });
  const [row] = await tx
    .insert(workOrder)
    .values({
      id: input.id,
      organizationId: env.organizationId,
      code,
      title: input.title,
      description: input.description ?? "",
      kind: kind.key,
      priority,
      review: policy.review,
      source: input.source,
      parentId: null,
      assetModule: primary.module,
      assetId: primary.id,
      areaId: input.areaId ?? null,
      routeId: input.routeId ?? null,
      location: null,
      locationNote: null,
      assignedToUserId: input.assigneeId ?? null,
      crewId: null,
      dueAt,
      createdByUserId: env.actor.userId,
    })
    .returning();
  await tx.insert(workOrderAsset).values({ organizationId: env.organizationId, workOrderId: input.id, module: primary.module, assetId: primary.id, role: "primary", addedByUserId: env.actor.userId });
  const payload = { kind: kind.key, assigneeId: input.assigneeId ?? null, crewId: null, selfRaised: false, parentId: null };
  const eventId = newId();
  await recordEvent({ tx, organizationId: env.organizationId, session: { user: { id: env.actor.userId } } }, { id: eventId, workOrderId: input.id, type: "create", outcome: "applied", payload, when: now });
  await env.audit({ action: "work_orders.create", subjectType: "work_order", subjectId: input.id, after: { code, title: input.title, ...payload } });
  await env.publish(workOrderCreated, {
    workOrderId: input.id,
    code,
    kind: kind.key,
    priority,
    assetModule: row!.assetModule,
    assetId: row!.assetId,
    areaId: row!.areaId,
    routeId: row!.routeId,
    parentId: null,
    assigneeId: input.assigneeId ?? null,
    selfRaised: false,
  });
  await noticeAssignment(tx, env.organizationId, {
    order: row!,
    assigneeId: input.assigneeId ?? null,
    // A job the system raises in someone's name (a schedule) is news even to that person.
    actingUserId: env.source === "system" ? null : env.actor.userId,
    eventId,
  });
  return { id: input.id, code, replayed: false };
}
