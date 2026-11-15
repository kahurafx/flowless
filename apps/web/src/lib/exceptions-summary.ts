import type { AgeBucket, ExceptionItem, ExceptionStatus, ExceptionType, ModuleKey, Permission } from "@flowless/shared-types";

/** One row of `exceptions.summary`'s `open`: a count of open exceptions sharing these attributes (already within the viewer's scope, K-03). */
export interface SummaryRow {
  type: ExceptionType;
  source: ExceptionItem["source"];
  status: ExceptionStatus;
  ownerUserId: string | null;
  bucket: AgeBucket;
  count: number;
}
export interface SummaryDay {
  day: string;
  raised: number;
  resolved: number;
}

export type WidgetGroupId = "finance" | "readings" | "field" | "platform";

interface GroupDef {
  id: WidgetGroupId;
  label: string;
  /** The viewer needs one of these to see the group when it has no rows (it then reads "nothing waiting"). */
  permissions: readonly Permission[];
  /** ...and the organization one of these modules, unless the list is empty (kernel). */
  modules: readonly ModuleKey[];
}

export const WIDGET_GROUPS: readonly GroupDef[] = [
  { id: "finance", label: "Finance", permissions: ["payments:read", "billing:read", "collections:read"], modules: ["payments", "billing", "collections"] },
  { id: "readings", label: "Readings and accounts", permissions: ["readings:read", "meters:read", "accounts:read"], modules: ["metering", "accounts"] },
  { id: "field", label: "Field and network", permissions: ["work_orders:read", "gis:read", "nrw:read", "inventory:read"], modules: ["work-orders", "gis", "nrw", "inventory"] },
  { id: "platform", label: "Platform health", permissions: ["settings:manage", "integrations:manage"], modules: [] },
];

/** Background and provider failures belong to Platform health whichever module raised them. */
const PLATFORM_TYPES = new Set<ExceptionType>(["JOB_FAILURE", "EVENT_FAILURE", "WEBHOOK_FAILURE", "IMPORT_FAILURE", "WALLET_VARIANCE", "WALLET_LOW_BALANCE"]);
const READINGS_TYPES = new Set<ExceptionType>(["NO_BASELINE", "UNBILLED_ACCOUNT"]);
const SOURCE_GROUP: Partial<Record<ExceptionItem["source"], WidgetGroupId>> = {
  payments: "finance",
  billing: "finance",
  collections: "finance",
  metering: "readings",
  accounts: "readings",
  portal: "readings",
  "work-orders": "field",
  gis: "field",
  inventory: "field",
  nrw: "field",
  kernel: "platform",
  communications: "platform",
  migration: "platform",
};

/** The widget group an exception belongs to by its type and raising module; null when none fits (it still counts in the shared widgets). */
export function groupOf(type: ExceptionType, source: ExceptionItem["source"]): WidgetGroupId | null {
  if (PLATFORM_TYPES.has(type)) return "platform";
  if (READINGS_TYPES.has(type)) return "readings";
  return SOURCE_GROUP[source] ?? null;
}

export interface WidgetSelection {
  /** Groups with something waiting, in display order. */
  shown: WidgetGroupId[];
  /** Groups the viewer could see but that have nothing waiting: a calm line, not a chart. */
  clear: WidgetGroupId[];
}

/**
 * Which widget groups to draw, from what the viewer may do and what is in their scoped list
 * (never from a role name). A group with rows always shows; one without shows as "clear" only
 * when the viewer holds a matching read permission and a matching module is licensed.
 */
export function selectWidgetGroups(input: {
  permissions: readonly Permission[];
  entitlements: readonly ModuleKey[];
  open: readonly Pick<SummaryRow, "type" | "source">[];
}): WidgetSelection {
  const withRows = new Set(input.open.map((r) => groupOf(r.type, r.source)));
  const shown: WidgetGroupId[] = [];
  const clear: WidgetGroupId[] = [];
  for (const group of WIDGET_GROUPS) {
    if (withRows.has(group.id)) shown.push(group.id);
    else if (
      group.permissions.some((p) => input.permissions.includes(p)) &&
      (group.modules.length === 0 || group.modules.some((m) => input.entitlements.includes(m)))
    )
      clear.push(group.id);
  }
  return { shown, clear };
}

export interface Ranked<K> {
  key: K;
  count: number;
  overdue: number;
}
export type BucketCounts = Record<AgeBucket, number>;
const emptyBuckets = (): BucketCounts => ({ fresh: 0, ageing: 0, overdue: 0 });

export interface GroupSummary {
  id: WidgetGroupId;
  count: number;
  byBucket: BucketCounts;
  byType: Ranked<ExceptionType>[];
}

export interface Summary {
  total: number;
  byBucket: BucketCounts;
  unowned: number;
  /** Open items owned by the viewer. */
  mine: number;
  groups: Partial<Record<WidgetGroupId, GroupSummary>>;
  /** Items no group claims still appear here and in the shared widgets. */
  byModule: Ranked<ExceptionItem["source"]>[];
  /** Per owner (null: unassigned), largest first. */
  workload: Ranked<string | null>[];
  trend: { days: SummaryDay[]; raised: number; resolved: number };
}

function bump<K>(map: Map<K, Ranked<K>>, key: K, row: Pick<SummaryRow, "count" | "bucket">) {
  const entry = map.get(key) ?? { key, count: 0, overdue: 0 };
  entry.count += row.count;
  if (row.bucket === "overdue") entry.overdue += row.count;
  map.set(key, entry);
}
const ranked = <K>(map: Map<K, Ranked<K>>) => [...map.values()].sort((a, b) => b.count - a.count || b.overdue - a.overdue);

/** The numbers behind the summary page, from the aggregate only (demo rows never get here). */
export function summarise(input: { open: readonly SummaryRow[]; days: readonly SummaryDay[]; viewerId: string }): Summary {
  const byBucket = emptyBuckets();
  const modules = new Map<ExceptionItem["source"], Ranked<ExceptionItem["source"]>>();
  const owners = new Map<string | null, Ranked<string | null>>();
  const perGroup = new Map<WidgetGroupId, { count: number; byBucket: BucketCounts; types: Map<ExceptionType, Ranked<ExceptionType>> }>();
  let total = 0;
  let unowned = 0;
  let mine = 0;
  for (const row of input.open) {
    total += row.count;
    byBucket[row.bucket] += row.count;
    if (row.ownerUserId === null) unowned += row.count;
    if (row.ownerUserId === input.viewerId) mine += row.count;
    bump(modules, row.source, row);
    bump(owners, row.ownerUserId, row);
    const id = groupOf(row.type, row.source);
    if (id) {
      const g = perGroup.get(id) ?? { count: 0, byBucket: emptyBuckets(), types: new Map() };
      g.count += row.count;
      g.byBucket[row.bucket] += row.count;
      bump(g.types, row.type, row);
      perGroup.set(id, g);
    }
  }
  const groups: Summary["groups"] = {};
  for (const [id, g] of perGroup) groups[id] = { id, count: g.count, byBucket: g.byBucket, byType: ranked(g.types) };
  return {
    total,
    byBucket,
    unowned,
    mine,
    groups,
    byModule: ranked(modules),
    workload: ranked(owners),
    trend: {
      days: [...input.days],
      raised: input.days.reduce((n, d) => n + d.raised, 0),
      resolved: input.days.reduce((n, d) => n + d.resolved, 0),
    },
  };
}

/** The grid (`/exceptions/queue`) filtered the way a widget segment or row says; params are the ones the grid reads. */
export function queueHref(filters: { type?: ExceptionType; age?: AgeBucket; owner?: string; module?: string } = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  const query = params.toString();
  return query ? `/exceptions/queue?${query}` : "/exceptions/queue";
}

const MODULE_LABELS: Record<string, string> = {
  kernel: "Platform",
  "work-orders": "Work orders",
  gis: "GIS and network",
  nrw: "Non-revenue water",
  communications: "Messages",
  migration: "Data migration",
};
export const moduleLabel = (source: string) => MODULE_LABELS[source] ?? source.charAt(0).toUpperCase() + source.slice(1);
