import { sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { customerGatewayProcedure, customerProcedure, moduleProcedure } from "../../trpc";
import { addressGate } from "./rate";
import { portalResolver } from "./session";

/*
 * The portal's procedure builders (K-04, NF-03, U-01). Three kinds, and none gives a customer anything of
 * the staff side:
 * - `staff.read` / `staff.manage`: staff, through `moduleProcedure("portal", ...)` (`portal:manage` for
 *   changes). They act on the whole organization, so a member limited to some areas is refused (K-03).
 * - `gateway`: before sign-in. The organization comes from the `orgCode` in the input.
 * - `customer`: a signed-in portal customer. `ctx.customer` is `{ identityId, customerIds }`, the only
 *   ids a portal read may be given.
 */
function wholeOrganization<T extends ReturnType<typeof moduleProcedure>>(procedure: T) {
  return procedure.use(async ({ ctx, next }) => {
    if ((await ctx.scope()).kind !== "all") throw new TRPCError({ code: "FORBIDDEN", message: "Managing the portal needs access to the whole organization" });
    return next();
  });
}

export const portalProcedures = {
  staffRead: moduleProcedure("portal", "accounts:read"),
  staffManage: wholeOrganization(moduleProcedure("portal", "portal:manage", "accounts:read")),
  gateway: customerGatewayProcedure("portal", {
    async lookup(db, code) {
      const rows = await db.execute<{ id: string; name: string }>(sql`select id, name from portal.organization_by_code(${code})`);
      return rows[0] ?? null;
    },
    before: ({ clientIp }) => addressGate(clientIp),
  }),
  customer: customerProcedure("portal", portalResolver),
};
