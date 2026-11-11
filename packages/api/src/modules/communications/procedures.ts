import { moduleProcedure } from "../../trpc";

/**
 * The Communications procedures (K-04, NF-03): the module's licence first, then the permission.
 * - `read` (`communications:read`): messages, the wallet balance, the fallback queue.
 * - `send` (`communications:send`): reserved for campaigns and manual sends (C3).
 */
export const communicationsProcedures = {
  read: moduleProcedure("communications", "communications:read"),
  send: moduleProcedure("communications", "communications:read", "communications:send"),
};
