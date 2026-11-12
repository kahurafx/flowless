import {
  ITEM_KINDS,
  ITEM_TRACKING,
  MATERIAL_CHARGE_REASONS,
  MATERIAL_CHARGE_STATUSES,
  MATERIAL_PRICING_BASES,
  MOVEMENT_KINDS,
  SERIAL_EVENT_KINDS,
  SERIAL_STATUSES,
  type ItemKind,
  type ItemTracking,
  type MaterialChargeReason,
  type MaterialChargeStatus,
  type MaterialPricingBasis,
  type MovementKind,
  type SerialEventKind,
  type SerialStatus,
} from "@flowless/shared-types";
import { amountText, parseAmount } from "./money-input";
import type { Tone } from "./payments-view";

/*
 * The pure part of the Inventory screens (I-01 to I-05): labels, tones and the form mappers.
 * No I/O. Quantities stay decimal strings end to end (three places), money is bigint minor
 * units, and a markup is typed as a percentage and becomes basis points by string arithmetic.
 * The API validates again and stays the authority.
 */

export const ITEM_KIND_LABELS: Record<ItemKind, string> = { consumable: "Consumable", fitting: "Fitting", tool: "Tool" };
export const TRACKING_LABELS: Record<ItemTracking, string> = { quantity: "By quantity", serial: "By serial number" };
export const PRICING_BASIS_LABELS: Record<MaterialPricingBasis, string> = {
  sale_price: "The item's sale price a unit",
  cost_plus: "Cost plus a markup",
  charge_item_price: "The charge item's tariff price",
};

export const MOVEMENT_KIND_LABELS: Record<MovementKind, string> = {
  receipt: "Received",
  adjustment: "Adjusted",
  transfer: "Transferred",
  issue: "Issued",
  return: "Returned",
  consumption: "Consumed",
  write_off: "Written off",
  reversal: "Reversed",
};

export const SERIAL_STATUS_LABELS: Record<SerialStatus, string> = { in_store: "In a store", issued: "With a holder", installed: "Installed", removed: "Removed, in hand", retired: "Retired" };
export const SERIAL_STATUS_TONES: Record<SerialStatus, Tone> = { in_store: "secondary", issued: "info", installed: "success", removed: "warning", retired: "outline" };

export const SERIAL_EVENT_LABELS: Record<SerialEventKind, string> = {
  register: "Registered",
  transfer: "Moved between stores",
  issue: "Issued",
  return: "Returned to a store",
  install: "Installed",
  remove: "Removed",
  retire: "Retired",
};

export const CHARGE_STATUS_LABELS: Record<MaterialChargeStatus, string> = { charged: "Charged", skipped: "Not charged", failed: "Failed", reversed: "Reversed" };
export const CHARGE_STATUS_TONES: Record<MaterialChargeStatus, Tone> = { charged: "success", skipped: "secondary", failed: "destructive", reversed: "warning" };

export const CHARGE_REASON_LABELS: Record<MaterialChargeReason, string> = {
  charging_off: "Charging customers for materials is switched off",
  not_billable: "The item is not billable",
  no_work_order: "Consumed without a job",
  billing_off: "Billing is not licensed",
  work_orders_off: "Work Orders is not licensed",
  no_account: "The job is not about a customer account",
  account_status: "The account's status takes no material charges",
  zero_amount: "The price works out to nothing",
  replay: "Replayed event: charge it on purpose with Retry",
  reversed_before_charge: "Reversed before it was charged",
  returned: "Credited back when the consumption was reversed",
  charge_failed: "Billing refused the charge",
};

export const itemKindOptions = ITEM_KINDS.map((value) => ({ value, label: ITEM_KIND_LABELS[value] }));
export const trackingOptions = ITEM_TRACKING.map((value) => ({ value, label: TRACKING_LABELS[value] }));
export const pricingBasisOptions = MATERIAL_PRICING_BASES.map((value) => ({ value, label: PRICING_BASIS_LABELS[value] }));
export const movementKindOptions = MOVEMENT_KINDS.map((value) => ({ value, label: MOVEMENT_KIND_LABELS[value] }));
export const serialStatusOptions = SERIAL_STATUSES.map((value) => ({ value, label: SERIAL_STATUS_LABELS[value] }));
export const chargeStatusOptions = MATERIAL_CHARGE_STATUSES.map((value) => ({ value, label: CHARGE_STATUS_LABELS[value] }));
export const serialEventKinds = SERIAL_EVENT_KINDS;
export const chargeReasons = MATERIAL_CHARGE_REASONS;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (text: string | undefined): text is string => text !== undefined && UUID.test(text);

export const oneOf = <T extends string>(list: readonly T[], value: string | undefined): T | undefined => list.find((v) => v === value);

/* ---------- quantities ---------- */

/** A quantity or level: digits with at most three decimals, as the API takes it. */
const QUANTITY = /^\d{1,15}(\.\d{1,3})?$/;

/** The quantity text cleaned for sending (thousands separators and spaces dropped), or null when it is not a positive quantity. */
export function parseQuantity(text: string): string | null {
  const cleaned = text.trim().replace(/[,\s]/g, "");
  if (!QUANTITY.test(cleaned)) return null;
  return /^0+(\.0+)?$/.test(cleaned) ? null : cleaned;
}

/** A reorder level: a quantity that may be zero; empty means no level (null). */
export function parseLevel(text: string): { ok: true; value: string | null } | { ok: false } {
  const cleaned = text.trim().replace(/[,\s]/g, "");
  if (cleaned === "") return { ok: true, value: null };
  return QUANTITY.test(cleaned) ? { ok: true, value: cleaned } : { ok: false };
}

/** A quantity for display: trailing zeros after the point dropped ("12.500" is "12.5", "3.000" is "3"). */
export function showQuantity(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/, "") : value;
}

/* ---------- markup in basis points ---------- */

/** A percentage typed as text ("12.5") as basis points (1250), by string arithmetic. Null when not a percentage with at most two decimals, or above 1000. */
export function percentToBp(text: string): number | null {
  const m = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return bp > 100_000 ? null : bp;
}

/** Basis points as the percentage text a field holds (1250 is "12.5", 1000 is "10"). */
export function bpToPercent(bp: number): string {
  const whole = Math.floor(bp / 100);
  const frac = String(bp % 100).padStart(2, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

/* ---------- the item form ---------- */

export interface ItemForm {
  code: string;
  name: string;
  kind: string;
  tracking: string;
  unit: string;
  meterModel: boolean;
  reorderLevel: string;
  ownerUserId: string;
  chargeItemCode: string;
  billable: boolean;
  pricingBasis: string;
  salePrice: string;
  markupPercent: string;
}

export const emptyItemForm: ItemForm = {
  code: "",
  name: "",
  kind: "consumable",
  tracking: "quantity",
  unit: "each",
  meterModel: false,
  reorderLevel: "",
  ownerUserId: "",
  chargeItemCode: "",
  billable: false,
  pricingBasis: "",
  salePrice: "",
  markupPercent: "",
};

export interface ItemValue {
  code: string;
  name: string;
  kind: ItemKind;
  tracking: ItemTracking;
  unit: string;
  meterModel: boolean;
  reorderLevel: string | null;
  ownerUserId: string | null;
  chargeItemCode: string | null;
  billable: boolean;
  pricingBasis: MaterialPricingBasis | null;
  salePrice: bigint | null;
  markupBp: number | null;
}

type StoredItem = { code: string; name: string; kind: ItemKind; tracking: ItemTracking; unit: string; meterModel: boolean; reorderLevel: string | null; ownerUserId: string | null; chargeItemCode: string | null; billable: boolean; pricingBasis: MaterialPricingBasis | null; salePrice: bigint | null; markupBp: number | null };

export function itemToForm(item: StoredItem, currency: string): ItemForm {
  return {
    code: item.code,
    name: item.name,
    kind: item.kind,
    tracking: item.tracking,
    unit: item.unit,
    meterModel: item.meterModel,
    reorderLevel: item.reorderLevel === null ? "" : showQuantity(item.reorderLevel),
    ownerUserId: item.ownerUserId ?? "",
    chargeItemCode: item.chargeItemCode ?? "",
    billable: item.billable,
    pricingBasis: item.pricingBasis ?? "",
    salePrice: item.salePrice === null ? "" : amountText(item.salePrice, currency),
    markupPercent: item.markupBp === null ? "" : bpToPercent(item.markupBp),
  };
}

/** The item to send from the form, or everything wrong with it. Mirrors the API's rules (a billable item names a charge item and a basis with what it needs). */
export function itemFromForm(form: ItemForm, currency: string): { ok: true; value: ItemValue } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const code = form.code.trim();
  const name = form.name.trim();
  if (!code) problems.push("Give the item a code");
  if (!name) problems.push("Give the item a name");
  const kind = oneOf(ITEM_KINDS, form.kind);
  if (!kind) problems.push("Choose the kind");
  const tracking = oneOf(ITEM_TRACKING, form.tracking);
  if (!tracking) problems.push("Choose how it is counted");
  if (!form.unit.trim()) problems.push("Give the unit (each, m, kg, drum)");
  if (form.meterModel && tracking !== "serial") problems.push("A meter model is counted by serial number");
  const level = parseLevel(form.reorderLevel);
  if (!level.ok) problems.push("The reorder level is a quantity with up to three decimals");
  const chargeItemCode = form.chargeItemCode.trim() || null;
  let pricingBasis: MaterialPricingBasis | null = null;
  let salePrice: bigint | null = null;
  let markupBp: number | null = null;
  if (form.billable) {
    if (!chargeItemCode) problems.push("A billable item needs a charge item code");
    pricingBasis = oneOf(MATERIAL_PRICING_BASES, form.pricingBasis) ?? null;
    if (!pricingBasis) problems.push("A billable item needs a pricing basis");
    if (pricingBasis === "sale_price") {
      salePrice = parseAmount(form.salePrice, currency, { allowZero: true });
      if (salePrice === null) problems.push("Pricing by sale price needs the price, like 150.00");
    }
    if (pricingBasis === "cost_plus") {
      markupBp = percentToBp(form.markupPercent);
      if (markupBp === null) problems.push("Pricing by cost plus needs a markup percentage, like 12.5");
    }
  }
  if (problems.length > 0 || !kind || !tracking || !level.ok) return { ok: false, problems };
  return {
    ok: true,
    value: { code, name, kind, tracking, unit: form.unit.trim(), meterModel: form.meterModel, reorderLevel: level.value, ownerUserId: form.ownerUserId || null, chargeItemCode, billable: form.billable, pricingBasis, salePrice, markupBp },
  };
}

/** Only the fields that differ from the stored item, as `items.update` takes them (code, kind, tracking and unit never change). */
export function itemChanges(stored: StoredItem, next: ItemValue): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const keys = ["name", "meterModel", "reorderLevel", "ownerUserId", "chargeItemCode", "billable", "pricingBasis", "salePrice", "markupBp"] as const;
  for (const k of keys) {
    const a = k === "reorderLevel" ? (stored[k] === null ? null : showQuantity(stored[k])) : stored[k];
    const b = k === "reorderLevel" ? (next[k] === null ? null : showQuantity(next[k])) : next[k];
    if (a !== b) changes[k] = next[k];
  }
  return changes;
}

/* ---------- holders and places ---------- */

export type HolderRef = { kind: "crew" | "user"; id: string };
/** A holder as one select value ("user:<id>"). */
export const holderKey = (h: HolderRef) => `${h.kind}:${h.id}`;
export function parseHolderKey(value: string): HolderRef | null {
  const [kind, id] = value.split(":");
  return (kind === "crew" || kind === "user") && isUuid(id) ? { kind, id } : null;
}

/* ---------- serial numbers ---------- */

/** Serial numbers typed one per line (or separated by commas): trimmed, upper-cased, de-duplicated. Up to 200 at a time. */
export function parseSerialList(text: string): { serials: string[]; duplicates: string[]; tooMany: boolean } {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const serial = raw.trim().toUpperCase();
    if (!serial) continue;
    if (seen.has(serial)) duplicates.push(serial);
    else seen.add(serial);
  }
  const serials = [...seen];
  return { serials, duplicates, tooMany: serials.length > 200 };
}

/* ---------- movements ---------- */

/** A reversal cannot be reversed, and a movement already reversed cannot be reversed again. */
export const canReverse = (kind: MovementKind, alreadyReversed: boolean) => kind !== "reversal" && !alreadyReversed;

/** The ids of movements that a reversal in the list undoes. */
export const reversedIds = (rows: readonly { kind: string; reversesMovementId: string | null }[]): Set<string> => new Set(rows.flatMap((r) => (r.kind === "reversal" && r.reversesMovementId ? [r.reversesMovementId] : [])));

/** The newest `seq` on a page, to ask for the next older one; null when the page was not full. */
export const nextMovementCursor = (rows: readonly { seq: number }[], limit: number): number | null => (rows.length >= limit ? (rows[rows.length - 1]?.seq ?? null) : null);

/** Whether a member may consume or return stock from this holder: anyone with `inventory:issue`, otherwise only their own custody. */
export const mayActOnHolder = (canIssue: boolean, holder: HolderRef, selfId: string) => canIssue || (holder.kind === "user" && holder.id === selfId);

/** The service point a meter was installed at (the newest install event's reference). */
export const installedAt = (trail: readonly { kind: string; reference: string | null }[]): string | null => {
  for (let i = trail.length - 1; i >= 0; i--) {
    const e = trail[i]!;
    if (e.kind === "install") return e.reference;
    if (e.kind === "remove") return null;
  }
  return null;
};

/** Charges that Retry can act on. */
export const canRetryCharge = (status: MaterialChargeStatus, reason: MaterialChargeReason | null) => status === "failed" || (status === "skipped" && reason !== "reversed_before_charge");

/* ---------- settings ---------- */

export const CONSISTENCY_MODES = [
  { value: "after_removal", label: "After a meter was removed" },
  { value: "always", label: "Every connected service without a meter" },
  { value: "off", label: "Never" },
] as const;
