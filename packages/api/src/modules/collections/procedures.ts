import { moduleProcedure } from "../../trpc";

/**
 * The Collections procedures (K-04, NF-03): the module's licence first, then the permission.
 * - `read` (`collections:read`): tasks, runs, commitments, the disconnection list and its exclusions.
 * - `manage` (`collections:manage`): work tasks, run the evaluation, make and cancel commitments.
 *   Staged rules, commitment kinds and the imported-arrears switch are settings (`settings:manage`).
 */
export const collectionsProcedures = {
  read: moduleProcedure("collections", "collections:read"),
  manage: moduleProcedure("collections", "collections:read", "collections:manage"),
};
