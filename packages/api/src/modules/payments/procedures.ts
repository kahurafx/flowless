import { moduleProcedure } from "../../trpc";

/**
 * The Payments procedures (K-04, NF-03): the module's licence first, then the permission.
 * `ctx.viewer` carries the member's scope (K-03) for the queue.
 * - `read` (`payments:read`): the queue, one payment's detail and history, counts per state.
 * - `allocate` (`payments:allocate`): run posting again for a matched payment.
 * - `reverse` (`payments:reverse`): reverse a payment, reject a suspense item.
 * - `receipt` (`payments:receipt`): record a manual receipt, ask to cancel a receipt.
 * No procedure ingests a payment: provider adapters call `ingestPayment` in-process.
 */
function withViewer<T extends ReturnType<typeof moduleProcedure>>(procedure: T) {
  return procedure.use(async ({ ctx, next }) => next({ ctx: { viewer: { userId: ctx.session.user.id, scope: await ctx.scope() } } }));
}

export const paymentsProcedures = {
  read: withViewer(moduleProcedure("payments", "payments:read")),
  allocate: withViewer(moduleProcedure("payments", "payments:read", "payments:allocate")),
  reverse: withViewer(moduleProcedure("payments", "payments:read", "payments:reverse")),
  receipt: withViewer(moduleProcedure("payments", "payments:read", "payments:receipt")),
  /** Provider credentials (P-11): `payments:configure` only. */
  configure: moduleProcedure("payments", "payments:configure"),
};
