import { notFound } from "next/navigation";
import { connection } from "next/server";
import { accountLabels } from "./account-labels";
import { orNull } from "./accounts";
import { listPeople, nameOf, type Person } from "./people";
import { getApi, requireModule, type Session } from "./session";
import { holderKey, isUuid, movementKindOptions, oneOf, serialStatusOptions, chargeStatusOptions, type HolderRef } from "@/lib/inventory-view";
import { ITEM_KINDS, MATERIAL_CHARGE_STATUSES, MOVEMENT_KINDS, SERIAL_STATUSES } from "@flowless/shared-types";

/*
 * Inventory screens (I-01 to I-05). Every function needs Inventory licensed and `inventory:read`; changing
 * stock needs `inventory:issue` or `:manage`, which the buttons check and the procedures enforce. Crews,
 * accounts and jobs belong to other modules: they are named only when those modules are licensed and
 * readable, otherwise a short id shows. Nothing here reads another module's tables.
 */

export const requireInventory = () => requireModule("inventory", "inventory:read");

const holds = (session: Session, p: string) => session.access.permissions.some((x) => x === p);
const licensed = (session: Session, module: string) => session.organization.entitlements.some((m) => m === module);

function frame(session: Session) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    currency: session.organization.settings.currency,
    userId: session.user.id,
    can: { issue: holds(session, "inventory:issue"), manage: holds(session, "inventory:manage") },
    has: { workOrders: licensed(session, "work-orders"), accounts: licensed(session, "accounts"), billing: licensed(session, "billing") },
  };
}
export type Frame = ReturnType<typeof frame>;

export interface Option {
  value: string;
  label: string;
}

/** Everything the movement forms and the logs need to name things: items, stores, people and (when readable) crews. */
async function lookups(session: Session) {
  const { api } = await getApi();
  const workRead = licensed(session, "work-orders") && ["work_orders:read", "work_orders:assign", "work_orders:execute"].some((p) => holds(session, p));
  const [items, stores, people, crews] = await Promise.all([
    api.inventory.items.list({ limit: 500, offset: 0 }),
    api.inventory.stores.list(),
    listPeople(),
    workRead ? api.workOrders.crews.list().catch(() => []) : Promise.resolve([]),
  ]);
  return { items, stores, people, crews: crews.map((c) => ({ id: c.id, name: c.name })) };
}
type Lookups = Awaited<ReturnType<typeof lookups>>;

const itemOptions = (l: Lookups, quantityOnly = false): Option[] => l.items.filter((i) => !quantityOnly || (i.tracking === "quantity" && i.active)).map((i) => ({ value: i.id, label: `${i.code}, ${i.name}${i.tracking === "serial" ? " (serial)" : ""}` }));
const storeOptions = (l: Lookups, includeInactive = false): Option[] => l.stores.filter((s) => includeInactive || s.active).map((s) => ({ value: s.id, label: `${s.code}, ${s.name}` }));
const holderOptions = (l: Lookups): Option[] => [
  ...l.people.map((p) => ({ value: holderKey({ kind: "user", id: p.id }), label: `${p.name} (person)` })),
  ...l.crews.map((c) => ({ value: holderKey({ kind: "crew", id: c.id }), label: `${c.name} (crew)` })),
];

export const holderLabel = (l: { people: readonly Person[]; crews: readonly { id: string; name: string }[] }, h: HolderRef): string =>
  h.kind === "user" ? (nameOf(l.people as Person[], h.id) ?? "A colleague") : (l.crews.find((c) => c.id === h.id)?.name ?? `Crew ${h.id.slice(0, 8)}`);

/** Items with what the stores hold (computed) and whether each is at or below its reorder level. */
export async function listItemsPage(params: { q?: string | undefined; kind?: string | undefined; active?: string | undefined; low?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const kind = oneOf(ITEM_KINDS, params.kind);
  const items = await api.inventory.items.list({
    limit: 500,
    offset: 0,
    ...(params.q ? { search: params.q.slice(0, 60) } : {}),
    ...(kind ? { kind } : {}),
    ...(params.active === "yes" ? { active: true } : params.active === "no" ? { active: false } : {}),
    ...(params.low === "1" ? { belowReorder: true } : {}),
  });
  const people = await listPeople();
  return { items, people, ...frame(session) };
}

/** The create form needs the members for the owner picker. */
export async function getItemFormOptions() {
  await connection();
  const session = await requireInventory();
  const people = await listPeople();
  return { owners: people.map((p) => ({ value: p.id, label: p.name })), ...frame(session) };
}

/** One item with where it is held (stores and custody) and its recent movements. */
export async function getItemPage(id: string) {
  await connection();
  const session = await requireInventory();
  if (!isUuid(id)) notFound();
  const { api } = await getApi();
  const item = await orNull(api.inventory.items.get({ id }));
  if (!item) notFound();
  const [l, recent] = await Promise.all([lookups(session), api.inventory.stock.movements({ itemId: id, limit: 10 })]);
  const store = new Map(l.stores.map((s) => [s.id, s]));
  return {
    item,
    positions: item.positions.map((p) => ({ ...p, where: p.locationKind === "store" ? `${p.storeCode ?? ""}, ${store.get(p.locationId)?.name ?? ""}` : p.holder ? holderLabel(l, p.holder) : "A holder" })),
    recent: recent.map((m) => movementRow(m, l, new Map())),
    owners: l.people.map((p) => ({ value: p.id, label: p.name })),
    ownerName: nameOf(l.people, item.ownerUserId),
    ...frame(session),
  };
}
export type ItemPage = Awaited<ReturnType<typeof getItemPage>>;

/** Stores, and the holders who hold stock now (a holder appears when they hold something). */
export async function getStoresPage() {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const [l, onHand, custody] = await Promise.all([lookups(session), api.inventory.stock.onHand({}), api.inventory.stock.custody({})]);
  const lines = new Map<string, number>();
  for (const p of onHand) lines.set(p.locationId, (lines.get(p.locationId) ?? 0) + 1);
  const holders = new Map<string, { key: string; label: string; kind: "crew" | "user"; lines: number }>();
  for (const p of custody) {
    if (!p.holder) continue;
    const key = holderKey(p.holder);
    const have = holders.get(key);
    holders.set(key, { key, label: holderLabel(l, p.holder), kind: p.holder.kind, lines: (have?.lines ?? 0) + 1 });
  }
  return {
    stores: l.stores.map((s) => ({ ...s, lines: lines.get(s.id) ?? 0 })),
    holders: [...holders.values()].sort((a, b) => a.label.localeCompare(b.label)),
    ...frame(session),
  };
}

/** Stock on hand per store and item, custody per holder and item, and the choices for the stock forms. */
export async function getStockPage(params: { item?: string | undefined; store?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const itemId = isUuid(params.item) ? params.item : undefined;
  const storeId = isUuid(params.store) ? params.store : undefined;
  const [l, onHand, custody] = await Promise.all([
    lookups(session),
    api.inventory.stock.onHand({ ...(itemId ? { itemId } : {}), ...(storeId ? { storeId } : {}) }),
    api.inventory.stock.custody({ ...(itemId ? { itemId } : {}) }),
  ]);
  const item = new Map(l.items.map((i) => [i.id, i]));
  const store = new Map(l.stores.map((s) => [s.id, s]));
  const name = (id: string) => ({ code: item.get(id)?.code ?? id.slice(0, 8), name: item.get(id)?.name ?? "", unit: item.get(id)?.unit ?? "", tracking: item.get(id)?.tracking ?? "quantity" });
  return {
    onHand: onHand.map((p) => ({ ...p, item: name(p.itemId), store: store.get(p.locationId)?.name ?? p.storeName ?? "" })),
    custody: custody.flatMap((p) => (p.holder ? [{ ...p, item: name(p.itemId), holderLabel: holderLabel(l, p.holder), holderKey: holderKey(p.holder) }] : [])),
    // Serial items move through the meter register, not by quantity.
    options: { items: itemOptions(l, true), stores: storeOptions(l), holders: holderOptions(l) },
    filters: { items: itemOptions(l), stores: storeOptions(l, true) },
    ...frame(session),
  };
}
export type StockPage = Awaited<ReturnType<typeof getStockPage>>;

type MovementDto = Awaited<ReturnType<Awaited<ReturnType<typeof getApi>>["api"]["inventory"]["stock"]["movements"]>>[number];

function movementRow(m: MovementDto, l: Lookups, places: Map<string, string>) {
  const store = new Map(l.stores.map((s) => [s.id, s.code]));
  const item = l.items.find((i) => i.id === m.itemId);
  const where = (id: string | null) => (id === null ? null : (store.get(id) ?? places.get(id) ?? "A holder"));
  return { ...m, itemCode: item?.code ?? m.itemId.slice(0, 8), itemUnit: item?.unit ?? "", from: where(m.fromLocationId), to: where(m.toLocationId), actor: nameOf(l.people, m.actorUserId) };
}

/** The movement log, newest first, filtered by item, place, work order and kind. */
export async function getMovementsPage(params: { item?: string | undefined; location?: string | undefined; workOrder?: string | undefined; kind?: string | undefined; before?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const limit = 50;
  const kind = oneOf(MOVEMENT_KINDS, params.kind);
  const before = params.before && /^\d{1,12}$/.test(params.before) ? Number(params.before) : undefined;
  const [l, rows, custody] = await Promise.all([
    lookups(session),
    api.inventory.stock.movements({
      limit,
      ...(isUuid(params.item) ? { itemId: params.item } : {}),
      ...(isUuid(params.location) ? { locationId: params.location } : {}),
      ...(isUuid(params.workOrder) ? { workOrderId: params.workOrder } : {}),
      ...(kind ? { kinds: [kind] } : {}),
      ...(before ? { before } : {}),
    }),
    api.inventory.stock.custody({}),
  ]);
  const places = new Map(custody.flatMap((p) => (p.holder ? [[p.locationId, holderLabel(l, p.holder)] as const] : [])));
  const reversedBy = new Map(rows.flatMap((r) => (r.kind === "reversal" && r.reversesMovementId ? [[r.reversesMovementId, r.id] as const] : [])));
  // A reversal may sit on an earlier page than the movement it undoes; the one-reversal rule is the API's, this only hides the button.
  const workOrderLinks = licensed(session, "work-orders");
  return {
    rows: rows.map((m) => ({ ...movementRow(m, l, places), reversed: reversedBy.has(m.id) })),
    limit,
    filters: {
      items: itemOptions(l),
      places: [...storeOptions(l, true), ...[...places].map(([value, label]) => ({ value, label: `${label} (custody)` }))],
      kinds: movementKindOptions,
      workOrder: isUuid(params.workOrder) ? params.workOrder : "",
    },
    workOrderLinks,
    ...frame(session),
  };
}
export type MovementsPage = Awaited<ReturnType<typeof getMovementsPage>>;

/** The serialized meters register: status, place and the custody trail on its own page. */
export async function getSerialsPage(params: { item?: string | undefined; status?: string | undefined; store?: string | undefined; q?: string | undefined; page?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const limit = 50;
  const offset = Math.max(0, Math.min(100_000, Number(params.page ?? "0") || 0)) * limit;
  const status = oneOf(SERIAL_STATUSES, params.status);
  const [l, units] = await Promise.all([
    lookups(session),
    api.inventory.serials.list({ limit, offset, ...(isUuid(params.item) ? { itemId: params.item } : {}), ...(isUuid(params.store) ? { storeId: params.store } : {}), ...(status ? { status } : {}), ...(params.q ? { search: params.q.slice(0, 64) } : {}) }),
  ]);
  const store = new Map(l.stores.map((s) => [s.id, s]));
  return {
    units: units.map((u) => ({ ...u, place: u.holder ? holderLabel(l, u.holder) : u.storeCode ? `${u.storeCode}, ${store.get(u.locationId ?? "")?.name ?? ""}` : null })),
    page: offset / limit,
    hasMore: units.length === limit,
    filters: { items: itemOptions(l).filter((o) => l.items.find((i) => i.id === o.value)?.tracking === "serial"), stores: storeOptions(l, true), statuses: serialStatusOptions },
    options: { items: l.items.filter((i) => i.tracking === "serial" && i.active).map((i) => ({ value: i.id, label: `${i.code}, ${i.name}` })), stores: storeOptions(l), holders: holderOptions(l) },
    ...frame(session),
  };
}
export type SerialsPage = Awaited<ReturnType<typeof getSerialsPage>>;

const safeDecode = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** One meter unit with its custody trail. The service point is named only when Accounts is licensed and readable. */
export async function getSerialPage(serial: string) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const unit = await orNull(api.inventory.serials.get({ serial: safeDecode(serial).slice(0, 64) }));
  if (!unit) notFound();
  const [l, custody] = await Promise.all([lookups(session), api.inventory.stock.custody({ itemId: unit.itemId })]);
  const store = new Map(l.stores.map((s) => [s.id, s]));
  const places = new Map(custody.flatMap((p) => (p.holder ? [[p.locationId, holderLabel(l, p.holder)] as const] : [])));
  const where = (id: string | null) => (id === null ? null : store.get(id) ? `${store.get(id)!.code}, ${store.get(id)!.name}` : (places.get(id) ?? "A holder"));
  return {
    unit,
    place: where(unit.locationId),
    trail: unit.trail.map((e) => ({ ...e, to: where(e.toLocationId), actor: nameOf(l.people, e.actorUserId) })),
    options: { stores: storeOptions(l), holders: holderOptions(l) },
    ...frame(session),
  };
}
export type SerialPage = Awaited<ReturnType<typeof getSerialPage>>;

/** The valuation report: quantity and value per item, in stores and in custody (computed, never stored). */
export async function getValuationPage(params: { item?: string | undefined; detail?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const detail = params.detail === "1";
  const [l, report] = await Promise.all([lookups(session), api.inventory.valuation.report({ locations: detail, ...(isUuid(params.item) ? { itemId: params.item } : {}) })]);
  const store = new Map(l.stores.map((s) => [s.id, s]));
  return {
    report: {
      ...report,
      rows: report.rows.map((r) => ({
        ...r,
        locations: r.locations.map((x) => ({ ...x, label: x.kind === "store" ? `${x.storeCode ?? ""}, ${store.get(x.locationId)?.name ?? ""}` : x.holder ? holderLabel(l, x.holder) : "A holder" })),
      })),
    },
    detail,
    items: itemOptions(l),
    ...frame(session),
  };
}
export type ValuationPage = Awaited<ReturnType<typeof getValuationPage>>;

/** Material charges (I-05): which consumptions were charged, skipped (and why) or failed. */
export async function getChargesPage(params: { status?: string | undefined; item?: string | undefined; workOrder?: string | undefined; page?: string | undefined }) {
  await connection();
  const session = await requireInventory();
  const { api } = await getApi();
  const limit = 100;
  const offset = Math.max(0, Math.min(10_000, Number(params.page ?? "0") || 0)) * limit;
  const status = oneOf(MATERIAL_CHARGE_STATUSES, params.status);
  const [l, rows] = await Promise.all([
    lookups(session),
    api.inventory.charges.list({ limit, offset, ...(status ? { status } : {}), ...(isUuid(params.item) ? { itemId: params.item } : {}), ...(isUuid(params.workOrder) ? { workOrderId: params.workOrder } : {}) }),
  ]);
  // Account names only while Accounts is licensed and the member can read it; otherwise a short id.
  const labels = licensed(session, "accounts") && holds(session, "accounts:read") ? await accountLabels(rows.flatMap((r) => (r.accountId ? [r.accountId] : []))) : new Map();
  return {
    rows: rows.map((r) => ({ ...r, account: r.accountId ? (labels.get(r.accountId)?.number ?? null) : null, accountName: r.accountId ? (labels.get(r.accountId)?.customerName ?? null) : null })),
    page: offset / limit,
    hasMore: rows.length === limit,
    filters: { items: itemOptions(l), statuses: chargeStatusOptions },
    ...frame(session),
  };
}
export type ChargesPage = Awaited<ReturnType<typeof getChargesPage>>;

/** The three Inventory settings, with the people and stores their pickers offer. Needs the module and `settings:manage`. */
export async function getInventorySettingsOptions() {
  await connection();
  const session = await requireModule("inventory", "settings:manage");
  const { api } = await getApi();
  const [people, stores] = await Promise.all([listPeople(), api.inventory.stores.list()]);
  return {
    people: people.map((p) => ({ value: p.id, label: p.name })),
    stores: stores.filter((s) => s.active).map((s) => ({ value: s.id, label: `${s.code}, ${s.name}` })),
    billingLicensed: licensed(session, "billing"),
  };
}
