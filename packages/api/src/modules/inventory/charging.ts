import type { Transaction } from "@flowless/db";
import { item, materialCharge, stockMovement } from "@flowless/db/schema/inventory";
import { MATERIAL_CHARGE_STATUSES, type MaterialChargeReason, type MaterialChargeStatus } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv, type ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { defineConsumer } from "../../kernel/events";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { accountStatusOf, servicePointOf } from "../accounts";
import { postOneOffCharge, reverseOneOffCharge } from "../billing";
import { jobSubject } from "../work-orders";
import { materialPricing } from "./charging-pricing";
import { materialChargingSetting } from "./charging-settings";
import { stockMoved } from "./events";

/*
 * Charging the customer for material consumed on a job (I-05). Inventory consumes its own `inventory.stock_moved`:
 *
 *  - a `consumption` with a job: if charging is on (`inventory.materialCharging`), the item is billable, Billing and
 *    Work Orders are licensed and the job resolves to a customer account, Billing's published `postOneOffCharge` posts
 *    one invoice (idempotency key `material:<movement id>`). Anything else is recorded as skipped, with the reason.
 *  - a `reversal` of a consumption: the invoice is voided through `reverseOneOffCharge` (a mirror reversal; nothing is
 *    edited). A reversal that arrives before the charge was made marks the consumption reversed, so a retry never charges it.
 *  - `return` movements are unused stock coming back to a store: they were never charged, so nothing changes.
 *
 * One `material_charge` row per consumption movement is the decision staff see. A refusal Billing can predict (no
 * amount in force, unknown invoice type, a note against the invoice) is a `failed` row and a `MATERIAL_CHARGE_FAILED`
 * exception with an owner; an unexpected error is thrown so the outbox retries. A replayed event never charges (an
 * import or a replay must not bill): it records `skipped: replay` when nothing is recorded yet, and `charges.retry`
 * charges it on purpose.
 */

type ChargeRow = typeof materialCharge.$inferSelect;
type MovementRow = typeof stockMovement.$inferSelect;

const exceptionKey = (movementId: string) => `material_charge:${movementId}`;
export const chargeKey = (movementId: string) => `material:${movementId}`;
export const reversalKey = (movementId: string) => `material-reversal:${movementId}`;

const lock = (tx: Transaction, movementId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`material_charge:${movementId}`}, 0))`);

async function movementOf(tx: Transaction, id: string): Promise<MovementRow | null> {
  const [row] = await tx.select().from(stockMovement).where(eq(stockMovement.id, id));
  return row ?? null;
}

async function chargeOf(tx: Transaction, movementId: string): Promise<ChargeRow | null> {
  const [row] = await tx.select().from(materialCharge).where(eq(materialCharge.movementId, movementId));
  return row ?? null;
}

type Decision =
  | { status: "skipped"; reason: MaterialChargeReason; detail?: string; accountId?: string; basis?: ChargeRow["pricingBasis"] }
  | { status: "charged"; accountId: string; documentId: string; amount: bigint; basis: ChargeRow["pricingBasis"] }
  | { status: "failed"; detail: string; accountId?: string; basis?: ChargeRow["pricingBasis"] };

/** Works out what to do with one consumption. Predictable refusals come back as `failed`; anything else throws. */
async function decide(env: ActionEnv, movement: MovementRow): Promise<Decision> {
  const { tx, organizationId } = env;
  const setting = (await readSetting(tx, materialChargingSetting)).value;
  if (!setting.enabled) return { status: "skipped", reason: "charging_off" };
  const [it] = await tx.select().from(item).where(eq(item.id, movement.itemId));
  if (!it || !it.billable) return { status: "skipped", reason: "not_billable" };
  if (!movement.workOrderId) return { status: "skipped", reason: "no_work_order" };
  const licensed = await loadEntitlements(tx);
  if (!licensed.includes("billing")) return { status: "skipped", reason: "billing_off" };
  if (!licensed.includes("work-orders")) return { status: "skipped", reason: "work_orders_off" };

  const job = await jobSubject(tx, movement.workOrderId);
  let accountId: string | null = null;
  let servicePointId: string | undefined;
  if (job?.assetModule === "accounts" && job.assetId) {
    const sp = await servicePointOf(tx, job.assetId);
    if (sp) {
      accountId = sp.accountId;
      servicePointId = sp.servicePointId;
    } else if (await accountStatusOf(tx, job.assetId)) accountId = job.assetId;
  }
  if (!accountId) return { status: "skipped", reason: "no_account", detail: job ? `Job ${job.code} is not about a customer account` : "The job was not found" };

  const pricing = materialPricing({ basis: it.pricingBasis, salePrice: it.salePrice, markupBp: it.markupBp, lineValue: movement.lineValue });
  if (!pricing || !it.chargeItemCode) return { status: "failed", detail: `${it.code} is billable but its pricing is incomplete`, accountId };
  try {
    const result = await tx.transaction((sp) =>
      postOneOffCharge(systemEnv(sp as Transaction, organizationId), {
        idempotencyKey: chargeKey(movement.id),
        accountId,
        chargeItemCode: it.chargeItemCode!,
        invoiceTypeCode: setting.invoiceTypeCode,
        quantity: movement.quantity,
        pricing,
        description: `${it.name}, ${movement.quantity} ${it.unit}${job ? ` (job ${job.code})` : ""}`,
        servicePointId,
        source: { inventory: { movementId: movement.id, itemCode: it.code, workOrderId: movement.workOrderId, basis: it.pricingBasis, cost: movement.lineValue.toString() } },
      }),
    );
    if (result.outcome === "not_applicable") return { status: "skipped", reason: result.code, detail: result.message, accountId, basis: it.pricingBasis };
    return { status: "charged", accountId, documentId: result.documentId, amount: result.total, basis: it.pricingBasis };
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { status: "failed", detail: error.message, accountId, basis: it.pricingBasis };
  }
}

async function ownerOf(tx: Transaction, itemId: string, movement: MovementRow): Promise<string | null> {
  const setting = (await readSetting(tx, materialChargingSetting)).value;
  if (setting.ownerUserId) return setting.ownerUserId;
  const [it] = await tx.select({ owner: item.ownerUserId }).from(item).where(eq(item.id, itemId));
  return it?.owner ?? movement.actorUserId ?? null;
}

async function raiseFailure(tx: Transaction, organizationId: string, movement: MovementRow, detail: string, title: string): Promise<string> {
  const [it] = await tx.select({ code: item.code }).from(item).where(eq(item.id, movement.itemId));
  const row = await raiseException(tx, organizationId, {
    type: "MATERIAL_CHARGE_FAILED",
    source: "inventory",
    title: `${title}: ${it?.code ?? "item"}${movement.workOrderId ? " on a job" : ""}`,
    detail,
    subject: movement.workOrderId ? { kind: "work_order", ref: movement.workOrderId } : { kind: "item", ref: movement.itemId },
    ownerUserId: await ownerOf(tx, movement.itemId, movement),
    dedupeKey: exceptionKey(movement.id),
  });
  return row.id;
}

/** Writes the decision. `status` only moves forward, so a row already charged or reversed is never overwritten. */
async function record(env: ActionEnv, movement: MovementRow, existing: ChargeRow | null, d: Decision): Promise<ChargeRow> {
  const { tx, organizationId } = env;
  let exceptionId: string | null = null;
  if (d.status === "failed") exceptionId = await raiseFailure(tx, organizationId, movement, d.detail, "Material not charged");
  else await resolveByDedupeKey(tx, exceptionKey(movement.id), d.status === "charged" ? "Charged" : "No longer failing");
  const values = {
    status: d.status,
    reasonCode: d.status === "charged" ? null : d.status === "failed" ? "charge_failed" : d.reason,
    detail: d.status === "charged" ? null : d.detail ?? null,
    accountId: "accountId" in d ? (d.accountId ?? null) : null,
    documentId: d.status === "charged" ? d.documentId : null,
    amount: d.status === "charged" ? d.amount : null,
    pricingBasis: "basis" in d ? (d.basis ?? null) : null,
    exceptionId,
    updatedAt: new Date(),
  };
  if (existing) {
    const [row] = await tx.update(materialCharge).set(values).where(eq(materialCharge.id, existing.id)).returning();
    return row!;
  }
  const [row] = await tx
    .insert(materialCharge)
    .values({ organizationId, movementId: movement.id, itemId: movement.itemId, workOrderId: movement.workOrderId, quantity: movement.quantity, ...values })
    .returning();
  return row!;
}

/** Charges (or decides not to charge) one consumption. `retry` re-evaluates a skipped or failed one. */
export async function chargeConsumption(env: ActionEnv, movementId: string, options: { replay?: boolean; retry?: boolean } = {}): Promise<ChargeRow | null> {
  const { tx } = env;
  await lock(tx, movementId);
  const movement = await movementOf(tx, movementId);
  if (!movement || movement.kind !== "consumption") return null;
  const existing = await chargeOf(tx, movementId);
  if (existing && (existing.status === "charged" || existing.status === "reversed")) return existing;
  if (existing && !options.retry) return existing;
  if (options.replay && !options.retry) {
    // A replayed or imported event never bills; it leaves a visible record so the office can charge it on purpose.
    return existing ?? record(env, movement, null, { status: "skipped", reason: "replay", detail: "The event was replayed; use retry to charge it" });
  }
  const decision = await decide(env, movement);
  const row = await record(env, movement, existing, decision);
  if (decision.status === "charged") {
    await env.audit({ action: "inventory.material_charged", subjectType: "inventory_movement", subjectId: movement.id, after: { documentId: decision.documentId, amount: decision.amount.toString(), accountId: decision.accountId } });
  }
  return row;
}

/** A consumption was undone: void its charge, or mark it so it is never charged. */
export async function reverseConsumption(env: ActionEnv, reversalMovementId: string, originalId: string): Promise<ChargeRow | null> {
  const { tx, organizationId } = env;
  await lock(tx, originalId);
  const original = await movementOf(tx, originalId);
  if (!original || original.kind !== "consumption") return null;
  const existing = await chargeOf(tx, originalId);
  if (existing?.status === "reversed") return existing;

  if (!existing || existing.status !== "charged") {
    const values = { status: "reversed" as const, reasonCode: "reversed_before_charge", detail: "The consumption was reversed; nothing was charged", reversalMovementId, exceptionId: null, updatedAt: new Date() };
    await resolveByDedupeKey(tx, exceptionKey(originalId), "The consumption was reversed");
    if (existing) return (await tx.update(materialCharge).set(values).where(eq(materialCharge.id, existing.id)).returning())[0]!;
    return (await tx.insert(materialCharge).values({ organizationId, movementId: originalId, itemId: original.itemId, workOrderId: original.workOrderId, quantity: original.quantity, ...values }).returning())[0]!;
  }

  try {
    if (!(await loadEntitlements(tx)).includes("billing")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Billing is not licensed: credit the invoice by hand when it is" });
    const undone = await tx.transaction((sp) =>
      reverseOneOffCharge(systemEnv(sp as Transaction, organizationId), { documentId: existing.documentId!, idempotencyKey: reversalKey(reversalMovementId), reason: "Material consumption reversed in inventory" }),
    );
    await resolveByDedupeKey(tx, exceptionKey(originalId), "Charge reversed");
    const [row] = await tx
      .update(materialCharge)
      .set({ status: "reversed", reasonCode: "returned", detail: null, reversalDocumentId: undone.reversalDocumentId, reversalMovementId, exceptionId: null, updatedAt: new Date() })
      .where(eq(materialCharge.id, existing.id))
      .returning();
    await env.audit({ action: "inventory.material_charge_reversed", subjectType: "inventory_movement", subjectId: originalId, after: { reversalDocumentId: undone.reversalDocumentId } });
    return row!;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    const exceptionId = await raiseFailure(tx, organizationId, original, `The charge could not be reversed: ${error.message}`, "Material charge not reversed");
    const [row] = await tx.update(materialCharge).set({ reversalMovementId, detail: `Reversal failed: ${error.message}`, exceptionId, updatedAt: new Date() }).where(eq(materialCharge.id, existing.id)).returning();
    return row!;
  }
}

/** I-05: charges a consumption when it is recorded, voids the charge when the consumption is reversed. */
export const chargeMaterialsConsumed = defineConsumer({
  name: "inventory.charge_materials_consumed",
  module: "inventory",
  event: stockMoved,
  async handle(ctx, e) {
    const env = systemEnv(ctx.tx, ctx.organizationId);
    if (e.kind === "consumption") await chargeConsumption(env, e.movementId, { replay: ctx.replay });
    else if (e.kind === "reversal" && e.reversesMovementId && !ctx.replay) await reverseConsumption(env, e.movementId, e.reversesMovementId);
  },
});

/** Retry for the office: re-evaluates a skipped or failed charge, or repeats a failed reversal. */
export async function retryCharge(env: ActionEnv, movementId: string): Promise<ChargeRow> {
  await lock(env.tx, movementId);
  const existing = await chargeOf(env.tx, movementId);
  if (!existing) {
    const m = await movementOf(env.tx, movementId);
    if (!m || m.kind !== "consumption") throw new TRPCError({ code: "NOT_FOUND", message: "That is not a consumption movement" });
  }
  if (existing?.status === "reversed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The consumption was reversed" });
  if (existing?.status === "charged") {
    if (!existing.reversalMovementId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Already charged" });
    const row = await reverseConsumption(env, existing.reversalMovementId, movementId);
    return row!;
  }
  const row = await chargeConsumption(env, movementId, { retry: true });
  await env.audit({ action: "inventory.material_charge_retry", subjectType: "inventory_movement", subjectId: movementId, after: { status: row?.status ?? null, reason: row?.reasonCode ?? null } });
  return row!;
}

export const chargeFilter = z.object({
  status: z.enum(MATERIAL_CHARGE_STATUSES).optional(),
  workOrderId: z.uuid().optional(),
  itemId: z.uuid().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

export const presentCharge = (r: ChargeRow & { itemCode?: string | null }) => ({
  movementId: r.movementId,
  itemId: r.itemId,
  itemCode: r.itemCode ?? null,
  workOrderId: r.workOrderId,
  status: r.status as MaterialChargeStatus,
  reasonCode: r.reasonCode as MaterialChargeReason | null,
  detail: r.detail,
  accountId: r.accountId,
  documentId: r.documentId,
  reversalDocumentId: r.reversalDocumentId,
  quantity: r.quantity,
  pricingBasis: r.pricingBasis,
  amount: r.amount,
  exceptionId: r.exceptionId,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/** Which consumptions were charged, skipped or failed, and why (newest first). */
export async function listCharges(tx: Transaction, f: z.infer<typeof chargeFilter>) {
  const rows = await tx
    .select({ c: materialCharge, itemCode: item.code })
    .from(materialCharge)
    .innerJoin(item, and(eq(item.organizationId, materialCharge.organizationId), eq(item.id, materialCharge.itemId)))
    .where(and(f.status ? eq(materialCharge.status, f.status) : undefined, f.workOrderId ? eq(materialCharge.workOrderId, f.workOrderId) : undefined, f.itemId ? eq(materialCharge.itemId, f.itemId) : undefined))
    .orderBy(desc(materialCharge.createdAt), desc(materialCharge.id))
    .limit(f.limit)
    .offset(f.offset);
  return rows.map((r) => presentCharge({ ...r.c, itemCode: r.itemCode }));
}
