import { memberPermission, type Transaction } from "@flowless/db";
import { workOrder } from "@flowless/db/schema/work-orders";
import { effectivePermissions, WORK_PRIORITIES } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { areasById } from "../../kernel/areas";
import { loadScope } from "../../kernel/scope";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { workOrderCreated } from "./events";
import { noticeAssignment } from "./notices";
import { effectivePolicy, kindPolicySetting } from "./policy";
import { need, type workOrderProcedures } from "./procedures";
import { DEFAULT_DUE_DAYS, loadOne, newId, nextCode, recordEvent, type WoCtx } from "./store";

/*
 * Bulk jobs (W-01, W-02, G-01): the office raises a capture sweep of one DMA (a kernel area at level "dma", K-02) and
 * splits it between field staff. One parent job (nobody's, finished by `finalize`) and one part per person, or one
 * unassigned part when nobody is named. Ported from Majimap's `createBulk` for the kinds with no roster (nodes,
 * structures, pipes). A kind says it is bulk with `bulk` on its definition (the work registry); Work Orders never names
 * a GIS kind. A kind with `bulk.roster` needs a list from the module that owns it (Accounts' service points, for
 * customers), which no module publishes yet, so it is refused here.
 */

/** The most people one bulk job is split between. */
export const MAX_BULK_ASSIGNEES = 50;

/** Split `n` things into parts of at most `size`, as evenly as possible, in order. */
export function planParts(n: number, size: number): number[] {
  if (n <= 0) return [];
  const parts = Math.ceil(n / size);
  const base = Math.floor(n / parts);
  const extra = n % parts;
  return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}

/** Hand parts to people in turn. Nobody to give them to leaves them for the office to assign. */
export function roundRobin(parts: number, people: readonly string[]): (string | null)[] {
  return Array.from({ length: parts }, (_, i) => (people.length ? people[i % people.length]! : null));
}

/** What a sweep splits into: one part per person, or a single unassigned part. */
export const sweepParts = (people: number) => planParts(Math.max(1, people), 1);

/** A part's id from its parent's and its place, so a retry (or a race) can never make a second part. */
export function partId(parentId: string, part: number): string {
  const bytes = createHash("sha1").update(`${parentId}:part:${part}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Members who can be given a job in a DMA: they carry out jobs (`work_orders:execute` or `assign`, roles plus grants)
 * and their scope covers the DMA (no restriction, or the DMA is in it or below something in it).
 */
export async function staffCovering(tx: Transaction, areaId: string): Promise<string[]> {
  const members = await tx.execute<{ user_id: string; role: string }>(sql`select user_id, role from kernel.organization_member_roles()`);
  const grants = await tx.select({ userId: memberPermission.userId, permission: memberPermission.permission }).from(memberPermission);
  const covering: string[] = [];
  for (const m of members) {
    const perms = effectivePermissions(m.role, grants.filter((g) => g.userId === m.user_id).map((g) => g.permission));
    if (!perms.has("work_orders:execute") && !perms.has("work_orders:assign")) continue;
    const scope = await loadScope(tx, m.user_id);
    if (scope.kind === "all" || scope.areaIds.has(areaId)) covering.push(m.user_id);
  }
  return covering;
}

/** The DMA a bulk job is for: a live area of level "dma" the caller's scope reaches. Anything else reads as not found. */
async function dmaOf(ctx: WoCtx, areaId: string) {
  const found = (await areasById(ctx.tx, [areaId])).get(areaId);
  const scope = ctx.visibility.scope;
  if (!found || found.level !== "dma" || found.archivedAt || (scope.kind === "limited" && !scope.areaIds.has(areaId))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a DMA to capture in" });
  }
  return found;
}

export function bulkProcedures(p: ReturnType<typeof workOrderProcedures>) {
  const manage = p.base.use(({ ctx, next }) => {
    need(ctx.abilities.assign, "work_orders:assign");
    return next();
  });

  function bulkKind(ctx: WoCtx, key: string) {
    const kind = ctx.work.getWorkKind(key);
    if (!kind || !kind.bulk || !ctx.work.availableKinds(ctx.licensed, ctx.level).some((k) => k.key === kind.key)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "That kind of job isn't available as a bulk job for this organization" });
    }
    if (kind.bulk.roster) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "This kind needs a list of customers from Accounts, which isn't available yet" });
    }
    return { kind, hint: kind.bulk.hint };
  }

  async function result(ctx: WoCtx, parentId: string) {
    const parent = await loadOne(ctx, parentId);
    const parts = await ctx.tx.select({ id: workOrder.id }).from(workOrder).where(eq(workOrder.parentId, parentId));
    return { id: parent.id, parent, partIds: parts.map((r) => r.id).sort() };
  }

  return {
    /**
     * What a bulk job would do, for the screen before it is raised (W-02): the DMA's name, who may be given a part (ids
     * only; the client names them), and how many jobs there would be. `assigneeIds` are checked as `createBulk`
     * would, and the ones that cannot take a part come back in `refused`.
     */
    bulkPreview: manage
      .input(z.object({ kind: z.string(), areaId: z.uuid(), assigneeIds: z.array(z.uuid()).max(MAX_BULK_ASSIGNEES).default([]) }))
      .query(async ({ ctx, input }) => {
        const { kind, hint } = bulkKind(ctx, input.kind);
        const dma = await dmaOf(ctx, input.areaId);
        const eligible = await staffCovering(ctx.tx, dma.id);
        const people = [...new Set(input.assigneeIds)];
        const parts = sweepParts(people.length).length;
        return {
          kind: { key: kind.key, label: kind.label, hint },
          area: { id: dma.id, code: dma.code, name: dma.name },
          eligibleUserIds: eligible,
          refused: people.filter((id) => !eligible.includes(id)).map((userId) => ({ userId, reason: "Does not carry out jobs in this DMA" })),
          parts,
          jobs: parts + 1,
          unassignedParts: people.length === 0 ? parts : 0,
        };
      }),

    /**
     * Raise a bulk job for a DMA (`work_orders:assign`): a parent and its parts, in one transaction. Assignees must carry
     * out jobs and cover the DMA, or the whole request is refused: nothing is skipped quietly. Supplying `id` makes a
     * retry return the same job: the parent is looked up under a lock and the parts' ids come from it.
     */
    createBulk: manage
      .input(
        z.object({
          id: z.uuid(),
          kind: z.string(),
          areaId: z.uuid(),
          title: z.string().trim().min(1).max(200),
          description: z.string().trim().max(4000).default(""),
          priority: z.enum(WORK_PRIORITIES).optional(),
          dueAt: z.date().optional(),
          assigneeIds: z.array(z.uuid()).max(MAX_BULK_ASSIGNEES).default([]),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const { kind } = bulkKind(ctx, input.kind);
        await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`work_order_create:${input.id}`}, 0))`);
        const [existing] = await ctx.tx.select().from(workOrder).where(eq(workOrder.id, input.id)).limit(1);
        if (existing) {
          if (existing.createdByUserId !== ctx.session.user.id) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
          return result(ctx, existing.id);
        }

        const dma = await dmaOf(ctx, input.areaId);
        const people = [...new Set(input.assigneeIds)];
        if (people.length) {
          const eligible = new Set(await staffCovering(ctx.tx, dma.id));
          const refused = people.filter((id) => !eligible.has(id));
          if (refused.length) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `${refused.length === 1 ? "One person" : `${refused.length} people`} can't be given a part: they don't carry out jobs in ${dma.name}`,
            });
          }
        }

        const policy = effectivePolicy(kind, await ctx.config(kindPolicySetting));
        const priority = input.priority ?? kind.defaultPriority ?? "normal";
        const dueAt = input.dueAt ?? new Date(Date.now() + (ctx.level === "full" && policy.slaHours ? policy.slaHours * 3_600_000 : DEFAULT_DUE_DAYS * 86_400_000));
        const sizes = sweepParts(people.length);
        const assignees = roundRobin(sizes.length, people);

        const make = async (job: { id: string; title: string; parentId: string | null; assigneeId: string | null; extra: Record<string, unknown> }) => {
          const code = await nextCode(ctx);
          // An id that exists in another organization is invisible to the check above and collides here.
          const inserted = await ctx.tx
            .insert(workOrder)
            .values({
              id: job.id,
              organizationId: ctx.organizationId,
              code,
              title: job.title,
              description: input.description,
              kind: kind.key,
              priority,
              review: policy.review,
              source: "Office",
              parentId: job.parentId,
              areaId: dma.id,
              assignedToUserId: job.assigneeId,
              dueAt,
              createdByUserId: ctx.session.user.id,
            })
            .returning()
            .catch((error: unknown) => {
              if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: "That id is already in use" });
              throw error;
            });
          const row = inserted[0];
          const payload = { kind: kind.key, assigneeId: job.assigneeId, crewId: null, selfRaised: false, parentId: job.parentId, bulk: true, areaId: dma.id, ...job.extra };
          const eventId = newId();
          await recordEvent(ctx, { id: eventId, workOrderId: job.id, type: "create", outcome: "applied", payload, when: new Date() });
          await ctx.audit({ action: "work_orders.create", subjectType: "work_order", subjectId: job.id, after: { code, title: job.title, ...payload } });
          await ctx.publish(workOrderCreated, {
            workOrderId: job.id,
            code,
            kind: kind.key,
            priority,
            assetModule: null,
            assetId: null,
            areaId: dma.id,
            routeId: null,
            parentId: job.parentId,
            assigneeId: job.assigneeId,
            selfRaised: false,
          });
          await noticeAssignment(ctx.tx, ctx.organizationId, { order: row!, assigneeId: job.assigneeId, actingUserId: ctx.session.user.id, eventId });
        };

        await make({ id: input.id, title: input.title, parentId: null, assigneeId: null, extra: { parts: sizes.length } });
        for (const [i] of sizes.entries()) {
          await make({
            id: partId(input.id, i + 1),
            title: `${input.title} · part ${i + 1} of ${sizes.length}`,
            parentId: input.id,
            assigneeId: assignees[i] ?? null,
            extra: { part: i + 1 },
          });
        }
        return result(ctx, input.id);
      }),
  };
}
