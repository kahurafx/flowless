"use server";

import { runAction } from "@/data/run-action";
import { getSession } from "@/data/session";
import { isUuid, itemChanges, itemFromForm, parseHolderKey, parseQuantity, parseSerialList, type ItemForm } from "@/lib/inventory-view";
import { parseAmount } from "@/lib/money-input";
import { optionalText } from "@/lib/optional-text";

/*
 * Server actions for the Inventory screens. Every change goes through the procedure, which checks the
 * licence, the permission and the stock rules; a refusal comes back as the dialog's message. Each
 * movement carries an id the browser minted when the dialog opened, so a retried submit is the same
 * movement and never a second one (I-01). Money arrives as text and becomes minor units here.
 */

const reasonOf = (text: string, what = "reason") => (text.trim().length >= 3 ? null : (`Give the ${what} (at least three characters)` as const));

/* ---------- items ---------- */

export async function createItemAction(form: ItemForm) {
  const { organization } = await getSession();
  const built = itemFromForm(form, organization.settings.currency);
  if (!built.ok) return { error: built.problems.join(". ") } as const;
  const v = built.value;
  return runAction((api) =>
    api.inventory.items
      .create({ code: v.code, name: v.name, kind: v.kind, tracking: v.tracking, unit: v.unit, meterModel: v.meterModel, reorderLevel: v.reorderLevel, ownerUserId: v.ownerUserId, chargeItemCode: v.chargeItemCode, billable: v.billable, pricingBasis: v.pricingBasis, salePrice: v.salePrice, markupBp: v.markupBp })
      .then((r) => ({ id: r.id })),
  );
}

export async function updateItemAction(id: string, form: ItemForm) {
  const { organization } = await getSession();
  const built = itemFromForm(form, organization.settings.currency);
  if (!built.ok) return { error: built.problems.join(". ") } as const;
  return runAction(async (api) => {
    const stored = await api.inventory.items.get({ id });
    const changes = itemChanges(stored, built.value);
    if (Object.keys(changes).length === 0) return null;
    await api.inventory.items.update({ id, ...changes });
    return null;
  });
}

export const setItemActiveAction = async (id: string, active: boolean) => runAction((api) => api.inventory.items.update({ id, active }).then(() => null));

/** Re-evaluates every reorder level now; the worker does it every minute. */
export const checkLowStockAction = async () => runAction((api) => api.inventory.lowStock.check());

/* ---------- stores ---------- */

export async function createStoreAction(input: { code: string; name: string }) {
  if (!input.code.trim() || !input.name.trim()) return { error: "Give the store a code and a name" } as const;
  return runAction((api) => api.inventory.stores.create({ code: input.code, name: input.name }).then((r) => ({ id: r.id })));
}

export async function updateStoreAction(input: { id: string; name: string; active: boolean }) {
  if (!input.name.trim()) return { error: "Give the store a name" } as const;
  return runAction((api) => api.inventory.stores.update({ id: input.id, name: input.name, active: input.active }).then(() => null));
}

/* ---------- stock movements ---------- */

export interface MoveInput {
  kind: "receive" | "adjust" | "transfer" | "writeOff" | "issue" | "return" | "consume";
  id: string;
  itemId: string;
  quantity: string;
  /** A store id, for receive, adjust, issue and return. */
  storeId?: string;
  /** Transfer: the two stores. */
  fromStoreId?: string;
  toStoreId?: string;
  /** "store:<id>" or "user:<id>" / "crew:<id>": where write-off and consume take stock from. */
  from?: string;
  /** "user:<id>" / "crew:<id>": issue to, return from. */
  holder?: string;
  direction?: "add" | "remove";
  unitCost?: string;
  reason?: string;
  note?: string;
  workOrderId?: string;
}

function placeOf(text: string | undefined): { storeId: string } | { holder: { kind: "crew" | "user"; id: string } } | null {
  if (!text) return null;
  if (text.startsWith("store:") && isUuid(text.slice(6))) return { storeId: text.slice(6) };
  const holder = parseHolderKey(text);
  return holder ? { holder } : null;
}

export async function moveStockAction(input: MoveInput) {
  const { organization } = await getSession();
  const currency = organization.settings.currency;
  if (!isUuid(input.itemId)) return { error: "Choose the item" } as const;
  const quantity = parseQuantity(input.quantity);
  if (quantity === null) return { error: "Enter the quantity as a number above zero with up to three decimals, like 2.5" } as const;
  const note = optionalText("note", input.note);
  const job = isUuid(input.workOrderId) ? { workOrderId: input.workOrderId } : {};
  if (input.workOrderId?.trim() && !isUuid(input.workOrderId.trim())) return { error: "A job reference is the job's id (a UUID); leave it empty when there is none" } as const;
  const base = { id: input.id, itemId: input.itemId, quantity, ...note };

  switch (input.kind) {
    case "receive": {
      if (!isUuid(input.storeId)) return { error: "Choose the store" } as const;
      const unitCost = parseAmount(input.unitCost ?? "", currency, { allowZero: true });
      if (unitCost === null) return { error: "Enter the cost of one unit as money, like 150.00" } as const;
      return runAction((api) => api.inventory.stock.receive({ ...base, storeId: input.storeId!, unitCost }).then((r) => ({ replayed: r.replayed })));
    }
    case "adjust": {
      if (!isUuid(input.storeId)) return { error: "Choose the store" } as const;
      const reason = reasonOf(input.reason ?? "");
      if (reason) return { error: reason } as const;
      const add = input.direction !== "remove";
      let unitCost: bigint | undefined;
      if (add && input.unitCost?.trim()) {
        const parsed = parseAmount(input.unitCost, currency, { allowZero: true });
        if (parsed === null) return { error: "Enter the cost of one unit as money, like 150.00, or leave it empty to use the store's average" } as const;
        unitCost = parsed;
      }
      return runAction((api) => api.inventory.stock.adjust({ ...base, storeId: input.storeId!, direction: add ? "add" : "remove", reason: input.reason!.trim(), ...(unitCost !== undefined ? { unitCost } : {}) }).then((r) => ({ replayed: r.replayed })));
    }
    case "transfer": {
      if (!isUuid(input.fromStoreId) || !isUuid(input.toStoreId)) return { error: "Choose both stores" } as const;
      if (input.fromStoreId === input.toStoreId) return { error: "Choose two different stores" } as const;
      return runAction((api) => api.inventory.stock.transfer({ ...base, fromStoreId: input.fromStoreId!, toStoreId: input.toStoreId! }).then((r) => ({ replayed: r.replayed })));
    }
    case "writeOff": {
      const from = placeOf(input.from);
      if (!from) return { error: "Choose where the stock is written off from" } as const;
      const reason = reasonOf(input.reason ?? "");
      if (reason) return { error: reason } as const;
      return runAction((api) => api.inventory.stock.writeOff({ ...base, from, reason: input.reason!.trim() }).then((r) => ({ replayed: r.replayed })));
    }
    case "issue": {
      const holder = parseHolderKey(input.holder ?? "");
      if (!isUuid(input.storeId) || !holder) return { error: "Choose the store and who receives the stock" } as const;
      return runAction((api) => api.inventory.stock.issue({ ...base, storeId: input.storeId!, holder, ...job }).then((r) => ({ replayed: r.replayed })));
    }
    case "return": {
      const holder = parseHolderKey(input.holder ?? "");
      if (!isUuid(input.storeId) || !holder) return { error: "Choose who returns the stock and the store it goes to" } as const;
      return runAction((api) => api.inventory.stock.returnFromHolder({ ...base, storeId: input.storeId!, holder, ...job }).then((r) => ({ replayed: r.replayed })));
    }
    case "consume": {
      const from = placeOf(input.from);
      if (!from) return { error: "Choose whose stock was used" } as const;
      return runAction((api) => api.inventory.stock.consume({ ...base, from, ...job }).then((r) => ({ replayed: r.replayed })));
    }
  }
}

export async function reverseMovementAction(input: { id: string; movementId: string; reason: string }) {
  const reason = reasonOf(input.reason);
  if (reason) return { error: reason } as const;
  return runAction((api) => api.inventory.stock.reverse({ id: input.id, movementId: input.movementId, reason: input.reason.trim() }).then(() => null));
}

/* ---------- serialized meters ---------- */

export async function registerSerialsAction(input: { itemId: string; storeId: string; serialsText: string; unitCost: string; ids: string[] }) {
  const { currency } = (await getSession()).organization.settings;
  if (!isUuid(input.itemId) || !isUuid(input.storeId)) return { error: "Choose the item and the store" } as const;
  const list = parseSerialList(input.serialsText);
  if (list.serials.length === 0) return { error: "Type at least one serial number" } as const;
  if (list.tooMany) return { error: "At most 200 serial numbers at a time" } as const;
  if (list.duplicates.length > 0) return { error: `Typed twice: ${list.duplicates.slice(0, 5).join(", ")}` } as const;
  let unitCost: bigint | null = null;
  if (input.unitCost.trim()) {
    unitCost = parseAmount(input.unitCost, currency, { allowZero: true });
    if (unitCost === null) return { error: "Enter the cost of one unit as money, like 4500.00, or leave it empty" } as const;
  }
  // One minted id per serial position, kept across retries by the dialog; a retry registers nothing twice.
  const units = list.serials.map((serial, i) => ({ id: input.ids[i] ?? crypto.randomUUID(), serial, unitCost }));
  return runAction((api) => api.inventory.serials.register({ itemId: input.itemId, storeId: input.storeId, units }).then(() => ({ registered: units.length })));
}

export interface SerialMove {
  kind: "transfer" | "issue" | "return" | "retire" | "install" | "remove";
  id: string;
  serial: string;
  storeId?: string;
  holder?: string;
  servicePointId?: string;
  /** "store:<id>" or holder key, for remove. */
  to?: string;
  reason?: string;
}

export async function moveSerialAction(input: SerialMove) {
  const { serial, id } = input;
  switch (input.kind) {
    case "transfer":
    case "return": {
      if (!isUuid(input.storeId)) return { error: "Choose the store" } as const;
      const storeId = input.storeId;
      return runAction((api) => (input.kind === "transfer" ? api.inventory.serials.transfer({ id, serial, storeId }) : api.inventory.serials.returnToStore({ id, serial, storeId })).then(() => null));
    }
    case "issue": {
      const holder = parseHolderKey(input.holder ?? "");
      if (!holder) return { error: "Choose who receives the meter" } as const;
      return runAction((api) => api.inventory.serials.issue({ id, serial, holder }).then(() => null));
    }
    case "retire": {
      const reason = reasonOf(input.reason ?? "");
      if (reason) return { error: reason } as const;
      return runAction((api) => api.inventory.serials.retire({ id, serial, reason: input.reason!.trim() }).then(() => null));
    }
    case "install": {
      if (!isUuid(input.servicePointId)) return { error: "Choose the service point" } as const;
      const servicePointId = input.servicePointId;
      return runAction((api) => api.inventory.serials.install({ id, serial, servicePointId }).then(() => null));
    }
    case "remove": {
      const to = placeOf(input.to);
      if (!to || !isUuid(input.servicePointId)) return { error: "Choose where the meter goes and the service point it came off" } as const;
      const servicePointId = input.servicePointId;
      return runAction((api) => api.inventory.serials.remove({ id, serial, servicePointId, to }).then(() => null));
    }
  }
}

/* ---------- material charges (I-05) ---------- */

export const retryChargeAction = async (movementId: string) => runAction((api) => api.inventory.charges.retry({ movementId }).then((r) => ({ status: r.status })));
