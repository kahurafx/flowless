import type { StaffActor, StaffDirectory, StaffResult } from "@flowless/auth";
import { memberAreaScope, memberPermission, memberRouteScope, type AuditSource } from "@flowless/db";
import { PERMISSIONS, ROLES, type Permission, type RoleKey, type Scope } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { permittedProcedure, router, tenantProcedure } from "../trpc";
import { listMemberPhones, memberPhone, saveMemberPhone } from "./member-phone";
import { isForeignKeyViolation } from "./pg-errors";

const permission = z.enum(PERMISSIONS as [Permission, ...Permission[]]);
const grantInput = z.object({ userId: z.uuid(), permission });
const role = z.enum(ROLES as [RoleKey, ...RoleKey[]]);
/** As typed; null or empty removes the number. */
const phone = z.string().trim().max(30).nullable();

/**
 * One identity change through `@flowless/auth`, which enforces who may give which role and
 * audits it. A member limited to some areas or routes may not: a new account covers the
 * whole organization, and a role applies wherever its holder works.
 */
async function changeStaff<T>(
  ctx: {
    staff?: StaffDirectory;
    organizationId: string;
    session: { user: { id: string } };
    permissions: ReadonlySet<Permission>;
    source?: AuditSource;
    scope: () => Promise<Scope>;
  },
  change: (staff: StaffDirectory, actor: StaffActor) => Promise<StaffResult<T>>,
): Promise<T> {
  if (!ctx.staff) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Staff accounts cannot be managed here" });
  if ((await ctx.scope()).kind === "limited") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only someone who covers the whole organization can manage staff accounts" });
  }
  const result = await change(ctx.staff, {
    organizationId: ctx.organizationId,
    userId: ctx.session.user.id,
    permissions: ctx.permissions,
    source: ctx.source ?? "api",
  });
  if (!result.ok) throw new TRPCError({ code: result.code, message: result.message });
  return result.value;
}

/** Phone numbers are personal data: like staff accounts, only for someone who covers the whole organization. */
async function requireWholeOrganization(ctx: { scope: () => Promise<Scope> }) {
  if ((await ctx.scope()).kind === "limited") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only someone who covers the whole organization can manage staff phone numbers" });
  }
}

/**
 * Staff, roles and permissions (K-03). Role defaults live in `@flowless/shared-types`; this
 * router adds staff accounts, changes roles, and manages the extra permissions and scope an
 * administrator gives a member.
 */
export const accessRouter = router({
  /** The caller's role and everything they may do, for gating navigation and actions. */
  me: tenantProcedure.query(async ({ ctx }) => {
    const scope = await ctx.scope();
    return {
      role: ctx.role,
      permissions: [...ctx.permissions].sort(),
      scope:
        scope.kind === "all"
          ? { kind: "all" as const }
          : { kind: "limited" as const, areaIds: [...scope.areaIds], routeIds: [...scope.routeIds] },
    };
  }),

  /** The caller's own phone number for staff notices (K-07), or null. */
  myPhone: tenantProcedure.query(async ({ ctx }) => ({ phone: await memberPhone(ctx.tx, ctx.session.user.id) })),

  /** Sets or removes the caller's own phone number. Returns it as stored (international digits). */
  setMyPhone: tenantProcedure
    .input(z.object({ phone }))
    .mutation(({ ctx, input }) => saveMemberPhone(ctx, ctx.session.user.id, input.phone)),

  /** Every member who has a phone number. Members not listed have none. */
  phones: permittedProcedure("access:manage").query(async ({ ctx }) => {
    await requireWholeOrganization(ctx);
    return listMemberPhones(ctx.tx);
  }),

  /** Sets or removes a member's phone number. */
  setPhone: permittedProcedure("access:manage")
    .input(z.object({ userId: z.uuid(), phone }))
    .mutation(async ({ ctx, input }) => {
      await requireWholeOrganization(ctx);
      return saveMemberPhone(ctx, input.userId, input.phone);
    }),

  /** Creates a staff account with a role and a temporary password. */
  addMember: permittedProcedure("access:manage")
    .input(
      z.object({
        name: z.string().trim().min(1).max(100),
        username: z.string().trim().min(1).max(32),
        password: z.string().min(10).max(128),
        role,
        email: z.email().optional(),
      }),
    )
    .mutation(({ ctx, input }) => changeStaff(ctx, (staff, actor) => staff.add(actor, input))),

  /** Changes another member's role. */
  setRole: permittedProcedure("access:manage")
    .input(z.object({ userId: z.uuid(), role, email: z.email().optional() }))
    .mutation(({ ctx, input }) => changeStaff(ctx, (staff, actor) => staff.setRole(actor, input))),

  /** Extra permissions granted to each member of the organization. */
  grants: permittedProcedure("access:manage").query(({ ctx }) =>
    ctx.tx
      .select({
        userId: memberPermission.userId,
        permission: memberPermission.permission,
        grantedBy: memberPermission.grantedBy,
        grantedAt: memberPermission.grantedAt,
      })
      .from(memberPermission)
      .orderBy(asc(memberPermission.userId), asc(memberPermission.permission)),
  ),

  /**
   * Grants one extra permission. The caller may only grant what they hold themselves, so
   * `access:manage` alone never escalates beyond its holder. Granting twice is a no-op.
   */
  grant: permittedProcedure("access:manage")
    .input(grantInput)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.permissions.has(input.permission)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You can only grant permissions you hold" });
      }
      try {
        const added = await ctx.tx
          .insert(memberPermission)
          .values({ ...input, organizationId: ctx.organizationId, grantedBy: ctx.session.user.id })
          .onConflictDoNothing()
          .returning({ permission: memberPermission.permission });
        if (added.length) {
          await ctx.audit({ action: "access.grant", subjectType: "member", subjectId: input.userId, after: { permission: input.permission } });
        }
      } catch (error) {
        if (isForeignKeyViolation(error)) throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
        throw error;
      }
    }),

  /** Removes an extra permission. Role defaults are not affected. */
  revoke: permittedProcedure("access:manage")
    .input(grantInput)
    .mutation(async ({ ctx, input }) => {
      const removed = await ctx.tx
        .delete(memberPermission)
        .where(and(eq(memberPermission.userId, input.userId), eq(memberPermission.permission, input.permission)))
        .returning({ permission: memberPermission.permission });
      if (removed.length) {
        await ctx.audit({ action: "access.revoke", subjectType: "member", subjectId: input.userId, before: { permission: input.permission } });
      }
    }),

  /** Each member's scope restrictions as granted (not expanded). Members not listed are unrestricted. */
  scopes: permittedProcedure("access:manage").query(async ({ ctx }) => {
    const [areas, routes] = await Promise.all([
      ctx.tx.select().from(memberAreaScope),
      ctx.tx.select().from(memberRouteScope),
    ]);
    const byUser = new Map<string, { userId: string; areaIds: string[]; routeIds: string[] }>();
    const entry = (userId: string) => byUser.get(userId) ?? byUser.set(userId, { userId, areaIds: [], routeIds: [] }).get(userId)!;
    for (const a of areas) entry(a.userId).areaIds.push(a.areaId);
    for (const r of routes) entry(r.userId).routeIds.push(r.routeId);
    return [...byUser.values()];
  }),

  /**
   * Replaces a member's scope (K-03). Empty lists make them unrestricted. A caller who is
   * restricted themselves may only hand out areas and routes inside their own scope, and
   * can never make anyone unrestricted.
   */
  setScope: permittedProcedure("access:manage")
    .input(z.object({ userId: z.uuid(), areaIds: z.array(z.uuid()).max(500), routeIds: z.array(z.uuid()).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const areaIds = [...new Set(input.areaIds)];
      const routeIds = [...new Set(input.routeIds)];
      const mine = await ctx.scope();
      if (mine.kind === "limited") {
        const outside = areaIds.some((id) => !mine.areaIds.has(id)) || routeIds.some((id) => !mine.routeIds.has(id));
        if (outside || (areaIds.length === 0 && routeIds.length === 0)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only give scope inside your own" });
        }
      }
      const beforeAreas = await ctx.tx.delete(memberAreaScope).where(eq(memberAreaScope.userId, input.userId)).returning();
      const beforeRoutes = await ctx.tx.delete(memberRouteScope).where(eq(memberRouteScope.userId, input.userId)).returning();
      try {
        const base = { organizationId: ctx.organizationId, userId: input.userId };
        if (areaIds.length) await ctx.tx.insert(memberAreaScope).values(areaIds.map((areaId) => ({ ...base, areaId })));
        if (routeIds.length) await ctx.tx.insert(memberRouteScope).values(routeIds.map((routeId) => ({ ...base, routeId })));
        const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
        const unchanged =
          same(beforeAreas.map((r) => r.areaId), areaIds) && same(beforeRoutes.map((r) => r.routeId), routeIds);
        if (!unchanged) {
          await ctx.audit({
            action: "access.set_scope",
            subjectType: "member",
            subjectId: input.userId,
            before: { areaIds: beforeAreas.map((r) => r.areaId), routeIds: beforeRoutes.map((r) => r.routeId) },
            after: { areaIds, routeIds },
          });
        }
      } catch (error) {
        if (isForeignKeyViolation(error)) throw new TRPCError({ code: "NOT_FOUND", message: "Member, area or route not found" });
        throw error;
      }
    }),
});
