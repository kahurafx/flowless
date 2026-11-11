import { TRPCError } from "@trpc/server";
import { moduleProcedure } from "../../trpc";

/**
 * The Migration procedures (K-04, NF-03): the module's licence first, then the permission. An import reaches every
 * account, so each also needs access to the whole organization (K-03).
 * - `read` (`migration:read`): batches, counts, templates, the error report.
 * - `run` (`migration:run`): create, stage, map, validate, dry-run and commit a batch.
 * - `rollback` (`migration:rollback`): undo a batch.
 */
function wholeOrganization<T extends ReturnType<typeof moduleProcedure>>(procedure: T) {
  return procedure.use(async ({ ctx, next }) => {
    if ((await ctx.scope()).kind !== "all") throw new TRPCError({ code: "FORBIDDEN", message: "Data migration needs access to the whole organization" });
    return next();
  });
}

export const migrationProcedures = {
  read: wholeOrganization(moduleProcedure("migration", "migration:read")),
  run: wholeOrganization(moduleProcedure("migration", "migration:read", "migration:run")),
  rollback: wholeOrganization(moduleProcedure("migration", "migration:read", "migration:rollback")),
  /** `migration:accept_variance`: accept (or reverse) a legacy-variance line at cutover (Q-06). Not in the manager role. */
  acceptVariance: wholeOrganization(moduleProcedure("migration", "migration:read", "migration:accept_variance")),
};
