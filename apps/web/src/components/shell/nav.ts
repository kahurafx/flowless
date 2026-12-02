import type { Entitlements, ModuleKey, Permission } from "@flowless/shared-types";
import {
  BadgeCheckIcon,
  DropletsIcon,
  GlobeIcon,
  MessageCircleWarningIcon,
  SplitIcon,
  BanknoteIcon,
  HandCoinsIcon,
  LandmarkIcon,
  KeyRoundIcon,
  WebhookIcon,
  ScaleIcon,
  DatabaseBackupIcon,
  RadarIcon,
  GitCompareIcon,
  ImportIcon,
  FileSpreadsheetIcon,
  MessageSquareWarningIcon,
  MessageSquareIcon,
  MegaphoneIcon,
  WalletIcon,
  FileEditIcon,
  BellOffIcon,
  PrinterIcon,
  SmartphoneIcon,
  CreditCardIcon,
  ContactRoundIcon,
  CoinsIcon,
  DatabaseZapIcon,
  FileTextIcon,
  GaugeIcon,
  GavelIcon,
  HourglassIcon,
  EraserIcon,
  CalendarClockIcon,
  FootprintsIcon,
  RouteIcon,
  RulerIcon,
  ScanLineIcon,
  ArrowLeftRightIcon,
  SlidersHorizontalIcon,
  SirenIcon,
  BarChart3Icon,
  LayersIcon,
  ReceiptTextIcon,
  FilePlus2Icon,
  ClipboardCheckIcon,
  ClipboardListIcon,
  GitMergeIcon,
  HistoryIcon,
  HomeIcon,
  InboxIcon,
  LifeBuoyIcon,
  MapIcon,
  MapPinnedIcon,
  SettingsIcon,
  PlugIcon,
  ReceiptIcon,
  NetworkIcon,
  ShieldCheckIcon,
  UsersIcon,
  UsersRoundIcon,
  PackageIcon,
  WarehouseIcon,
  BoxesIcon,
  ArrowRightLeftIcon,
  GaugeCircleIcon,
  ListChecksIcon,
  HandshakeIcon,
  PowerOffIcon,
  FileCheckIcon,
  ListTreeIcon,
  HexagonIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";

export type NavGroupId =
  | "overview" | "exceptions" | "approvals" | "customers" | "tariffs" | "billing" | "metering" | "payments"
  | "collections" | "communications" | "inventory" | "network" | "migration" | "integrations" | "reports" | "settings";

/** Sub-headings inside the Settings panel. */
export type NavSectionId = "organization" | "modules" | "access";

export interface NavItem {
  href: string;
  /** The sidebar group the item lives in (wayfinding only; the flat list and the palette ignore it). */
  group: NavGroupId;
  /** A sub-heading inside the group's panel (Settings only). */
  section?: NavSectionId;
  label: string;
  icon: LucideIcon;
  /** Shown only when the organization is licensed for it (K-04). Kernel items have none. */
  module?: ModuleKey;
  /** Shown only when the organization is licensed for any of these (a screen several modules bring, K-04). */
  anyModule?: readonly ModuleKey[];
  /** Shown only to members who hold it (K-03). */
  permission?: Permission;
  /** Shown only to members who hold at least one of these. */
  anyPermission?: readonly Permission[];
  /** Shown only to members whose access covers the whole organization (K-03): the screen's procedures refuse a member limited to some areas or routes. */
  wholeOrganization?: true;
}

/** The slice of the member's scope the navigation needs. */
export type NavScope = { kind: "all" } | { kind: "limited" };

/** Who sees jobs at all (the Work Orders router turns everyone else away). */
const WORK_PERMISSIONS = ["work_orders:read", "work_orders:execute", "work_orders:assign", "work_orders:review", "work_orders:cancel"] as const;

// Specific labels, named for what is there (apple-design: wayfinding).
const NAV: readonly NavItem[] = [
  { href: "/", group: "overview", label: "Overview", icon: HomeIcon },
  { href: "/exceptions", group: "exceptions", label: "Exceptions", icon: InboxIcon, permission: "exceptions:read" },
  // Approvals is a kernel screen (K-05): any member may open it, and sees only requests they are involved in.
  { href: "/approvals", group: "approvals", label: "Approvals", icon: BadgeCheckIcon },
  // The Accounts group (C-01 to C-12), kept together.
  { href: "/accounts", group: "customers", label: "Accounts", icon: UsersIcon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/customers", group: "customers", label: "Customers", icon: ContactRoundIcon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/applications", group: "customers", label: "Applications", icon: FilePlus2Icon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/data-quality", group: "customers", label: "Data quality", icon: DatabaseZapIcon, module: "accounts", permission: "accounts:read" },
  // The Tariffs group (T-01 to T-10): tariffs, categories, the charge catalog and invoice types.
  { href: "/tariffs", group: "tariffs", label: "Tariffs", icon: GaugeIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/categories", group: "tariffs", label: "Categories", icon: LayersIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/charges", group: "tariffs", label: "Charge catalog", icon: CoinsIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/invoice-types", group: "tariffs", label: "Invoice types", icon: ReceiptTextIcon, module: "tariffs", permission: "tariffs:read" },
  // The Billing group (Phase 5): cycles first; metering and operations follow.
  { href: "/billing/cycles", group: "billing", label: "Billing cycles", icon: CalendarClockIcon, module: "billing", permission: "billing:read" },
  { href: "/billing/cases", group: "billing", label: "Revenue cases", icon: SirenIcon, module: "billing", permission: "billing:read" },
  // The Metering group (Phase 5): the meter register, readings with their review, visits, rounds and handovers.
  { href: "/metering/meters", group: "metering", label: "Meters", icon: RulerIcon, module: "metering", permission: "meters:read" },
  { href: "/metering/readings", group: "metering", label: "Readings", icon: ScanLineIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/visits", group: "metering", label: "Visits", icon: FootprintsIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/rounds", group: "metering", label: "Reading rounds", icon: RouteIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/handovers", group: "metering", label: "Reading handovers", icon: ArrowLeftRightIcon, module: "metering", permission: "readings:read" },
  // Phase 9: reading disagreements are a Metering queue (customer readings against the reader's).
  { href: "/metering/disagreements", group: "metering", label: "Reading disagreements", icon: SplitIcon, module: "metering", permission: "readings:read" },
  // The Payments group (Phase 6): queue, suspense, manual receipts, claims, statement import, reconciliation.
  { href: "/payments", group: "payments", label: "Payments", icon: BanknoteIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/suspense", group: "payments", label: "Suspense", icon: MessageSquareWarningIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/receipts", group: "payments", label: "Manual receipts", icon: HandCoinsIcon, module: "payments", permission: "payments:receipt" },
  { href: "/payments/claims", group: "payments", label: "Payment claims", icon: LandmarkIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/statements", group: "payments", label: "Statement import", icon: FileSpreadsheetIcon, module: "payments", permission: "payments:reverse", wholeOrganization: true },
  { href: "/payments/reconciliation", group: "payments", label: "Reconciliation", icon: ScaleIcon, module: "payments", permission: "payments:read", wholeOrganization: true },
  // The Communications group (Phase 7): messages, campaigns, wallet, fallback queue, templates, opt-outs.
  { href: "/communications", group: "communications", label: "Messages", icon: MessageSquareIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/campaigns", group: "communications", label: "Campaigns", icon: MegaphoneIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/wallet", group: "communications", label: "SMS wallet", icon: WalletIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/fallback", group: "communications", label: "Fallback queue", icon: PrinterIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/templates", group: "communications", label: "Message templates", icon: FileEditIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/opt-outs", group: "communications", label: "Opt-outs", icon: BellOffIcon, module: "communications", permission: "communications:read" },
  // The Inventory group (Phase 10): items, stores, stock, movements, the meter register, valuation and material charges.
  { href: "/inventory", group: "inventory", label: "Inventory items", icon: PackageIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/stores", group: "inventory", label: "Stores and holders", icon: WarehouseIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/stock", group: "inventory", label: "Stock", icon: BoxesIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/movements", group: "inventory", label: "Stock movements", icon: ArrowRightLeftIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/serials", group: "inventory", label: "Meter register", icon: RulerIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/valuation", group: "inventory", label: "Stock valuation", icon: GaugeCircleIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/charges", group: "inventory", label: "Material charges", icon: ReceiptTextIcon, module: "inventory", permission: "inventory:read" },
  // The Migration group (Phase 8): batches, cutover reconciliation, the no-baseline holds and the parallel run.
  { href: "/migration", group: "migration", label: "Data import", icon: ImportIcon, module: "migration", permission: "migration:read", wholeOrganization: true },
  { href: "/migration/reconciliation", group: "migration", label: "Cutover reconciliation", icon: DatabaseBackupIcon, module: "migration", permission: "migration:read", wholeOrganization: true },
  { href: "/migration/baseline", group: "migration", label: "No baseline", icon: RadarIcon, module: "migration", permission: "migration:read", wholeOrganization: true },
  { href: "/migration/parallel-run", group: "migration", label: "Parallel run", icon: GitCompareIcon, module: "migration", permission: "migration:read", wholeOrganization: true },
  // The Collections group (Phase 10): tasks, commitments, the disconnection list and its requests.
  { href: "/collections/tasks", group: "collections", label: "Collection tasks", icon: ListChecksIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/commitments", group: "collections", label: "Commitments", icon: HandshakeIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/disconnection", group: "collections", label: "Disconnection list", icon: PowerOffIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/requests", group: "collections", label: "Disconnection requests", icon: ArrowRightLeftIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/final-bills", group: "collections", label: "Final bill review", icon: FileCheckIcon, module: "collections", permission: "collections:read" },
  // The Customer portal group (Phase 9): branding and claim codes, and the complaint desk.
  { href: "/portal-admin", group: "customers", label: "Customer portal", icon: GlobeIcon, module: "portal", permission: "portal:manage", wholeOrganization: true },
  { href: "/complaints", group: "customers", label: "Complaints", icon: MessageCircleWarningIcon, module: "portal", permission: "portal:manage", wholeOrganization: true },
  // The Collections group (Phase 10): disputes, write-offs and waivers, debtor ageing.
  { href: "/collections/disputes", group: "collections", label: "Disputes", icon: GavelIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/write-offs", group: "collections", label: "Write-offs and waivers", icon: EraserIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/ageing", group: "collections", label: "Debtor ageing", icon: HourglassIcon, module: "collections", permission: "collections:read" },
  // Integrations are a kernel screen (K-11): API keys and webhooks.
  { href: "/integrations/api-keys", group: "integrations", label: "API keys", icon: KeyRoundIcon, permission: "integrations:manage" },
  { href: "/integrations/webhooks", group: "integrations", label: "Webhooks", icon: WebhookIcon, permission: "integrations:manage" },
  // Work Orders shows at level basic or full: the Work Orders module or GIS (W-01).
  { href: "/work-orders", group: "network", label: "Work orders", icon: ClipboardListIcon, anyModule: ["work-orders", "gis"], anyPermission: WORK_PERMISSIONS },
  { href: "/work-orders/reviews", group: "network", label: "Job reviews", icon: ClipboardCheckIcon, anyModule: ["work-orders", "gis"], permission: "work_orders:review" },
  { href: "/work-orders/crews", group: "network", label: "Crews", icon: UsersRoundIcon, module: "work-orders", anyPermission: WORK_PERMISSIONS },
  { href: "/map", group: "network", label: "Network map", icon: MapPinnedIcon, module: "gis", permission: "gis:read" },
  { href: "/map/assets", group: "network", label: "Asset register", icon: ListTreeIcon, module: "gis", permission: "gis:read" },
  { href: "/map/dmas", group: "network", label: "DMAs | Zones", icon: HexagonIcon, module: "gis", permission: "gis:read" },
  { href: "/map/tiers", group: "network", label: "Tiers and subnetworks", icon: WorkflowIcon, module: "gis", permission: "gis:configure" },
  { href: "/map/reconcile", group: "network", label: "Network Pending changes", icon: GitMergeIcon, module: "gis", permission: "gis:post" },
  // Non-revenue water (Phase 11): the DMA water balances.
  { href: "/nrw", group: "network", label: "Non-revenue water", icon: DropletsIcon, module: "nrw", permission: "nrw:read" },
  // Reports are a kernel screen (X-01): the API lists only those the member may run.
  { href: "/reports", group: "reports", label: "Reports", icon: BarChart3Icon, permission: "reports:read" },
  { href: "/settings/organization", group: "settings", section: "organization", label: "Organization", icon: SettingsIcon },
  { href: "/settings/areas", group: "settings", section: "organization", label: "Areas and routes", icon: MapIcon },
  { href: "/settings/accounts", group: "settings", section: "modules", label: "Accounts settings", icon: FileTextIcon, module: "accounts", permission: "settings:manage" },
  { href: "/settings/billing", group: "settings", section: "modules", label: "Billing settings", icon: SlidersHorizontalIcon, module: "billing", permission: "settings:manage" },
  { href: "/settings/metering", group: "settings", section: "modules", label: "Metering settings", icon: SlidersHorizontalIcon, module: "metering", permission: "settings:manage" },
  { href: "/settings/payments", group: "settings", section: "modules", label: "Payments settings", icon: SlidersHorizontalIcon, module: "payments", permission: "settings:manage" },
  { href: "/settings/payments/providers", group: "settings", section: "modules", label: "Payment providers", icon: CreditCardIcon, module: "payments", permission: "payments:configure" },
  { href: "/settings/communications", group: "settings", section: "modules", label: "Communications settings", icon: SlidersHorizontalIcon, module: "communications", permission: "settings:manage" },
  { href: "/settings/communications/providers", group: "settings", section: "modules", label: "SMS providers", icon: SmartphoneIcon, module: "communications", permission: "communications:configure" },
  { href: "/settings/work-orders", group: "settings", section: "modules", label: "Work order settings", icon: SlidersHorizontalIcon, module: "work-orders", permission: "settings:manage" },
  { href: "/settings/inventory", group: "settings", section: "modules", label: "Inventory settings", icon: SlidersHorizontalIcon, module: "inventory", permission: "settings:manage" },
  { href: "/settings/nrw", group: "settings", section: "modules", label: "NRW settings", icon: SlidersHorizontalIcon, module: "nrw", permission: "settings:manage" },
  { href: "/settings/collections", group: "settings", section: "modules", label: "Collections settings", icon: SlidersHorizontalIcon, module: "collections", permission: "settings:manage" },
  { href: "/settings/portal", group: "settings", section: "modules", label: "Portal settings", icon: SlidersHorizontalIcon, module: "portal", permission: "settings:manage" },
  { href: "/settings/collections/disputes", group: "settings", section: "modules", label: "Dispute and write-off settings", icon: SlidersHorizontalIcon, module: "collections", permission: "settings:manage" },
  { href: "/settings/team", group: "settings", section: "access", label: "Team and permissions", icon: ShieldCheckIcon, permission: "access:manage" },
  { href: "/settings/audit", group: "settings", section: "access", label: "Audit log", icon: HistoryIcon, permission: "audit:read" },
  { href: "/settings/support", group: "settings", section: "access", label: "Support access", icon: LifeBuoyIcon, permission: "access:manage" },
];

/**
 * Navigation is built from entitlements and the member's permissions, never hard-coded
 * per tenant (K-03, K-04, NF-32). Hiding is for wayfinding; procedures enforce access. An item shows only when its page
 * would open: the same licence, permission and scope checks the page and its procedures make.
 */
export function navFor(entitlements: Entitlements, permissions: readonly Permission[], scope: NavScope = { kind: "all" }): NavItem[] {
  return NAV.filter(
    (item) =>
      (!item.wholeOrganization || scope.kind === "all") &&
      (!item.module || entitlements.includes(item.module)) &&
      (!item.anyModule || item.anyModule.some((m) => entitlements.includes(m))) &&
      (!item.permission || permissions.includes(item.permission)) &&
      (!item.anyPermission || item.anyPermission.some((p) => permissions.includes(p))),
  );
}

export function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** The one item that is current: the most specific match, so "Job reviews" is not also "Work orders". */
export function currentHref(pathname: string, items: readonly NavItem[]): string | null {
  const matches = items.filter((item) => isActive(pathname, item.href));
  return matches.reduce<string | null>((best, item) => (best === null || item.href.length > best.length ? item.href : best), null);
}

export interface NavGroup {
  id: NavGroupId;
  /** Named for what is inside (wayfinding). */
  label: string;
  icon: LucideIcon;
}

/** The order groups appear in. A group with one visible item is a direct link; with more it drills down. */
export const NAV_GROUPS: readonly NavGroup[] = [
  { id: "overview", label: "Overview", icon: HomeIcon },
  { id: "exceptions", label: "Exceptions", icon: InboxIcon },
  { id: "approvals", label: "Approvals", icon: BadgeCheckIcon },
  { id: "customers", label: "Customers and portal", icon: UsersIcon },
  { id: "tariffs", label: "Tariffs", icon: GaugeIcon },
  { id: "billing", label: "Billing", icon: ReceiptIcon },
  { id: "metering", label: "Meters and readings", icon: RulerIcon },
  { id: "payments", label: "Payments", icon: BanknoteIcon },
  { id: "collections", label: "Collections", icon: HandshakeIcon },
  { id: "communications", label: "Messages", icon: MessageSquareIcon },
  { id: "inventory", label: "Inventory", icon: PackageIcon },
  { id: "network", label: "Network and field work", icon: NetworkIcon },
  { id: "migration", label: "Data migration", icon: ImportIcon },
  { id: "integrations", label: "API and webhooks", icon: PlugIcon },
  { id: "reports", label: "Reports", icon: BarChart3Icon },
  { id: "settings", label: "Settings", icon: SettingsIcon },
];

export const NAV_SECTIONS: Readonly<Record<NavSectionId, string>> = {
  organization: "Organization",
  modules: "Module settings",
  access: "Access and audit",
};

/** At or below this many visible items overall, the sidebar is one flat list (no drill-down). */
export const FLAT_NAV_MAX = 8;

export interface NavSection {
  id: NavSectionId;
  label: string;
  items: NavItem[];
}

export interface GroupedNavGroup extends NavGroup {
  /** "direct" navigates; "drill" opens a second level. Always "direct" when the whole nav is flat. */
  kind: "direct" | "drill";
  items: NavItem[];
  /** Sub-headings inside the panel, when the items carry sections (Settings). Empty otherwise. */
  sections: NavSection[];
}

export interface GroupedNav {
  /** True for roles with few items: render the items as one flat list. */
  flat: boolean;
  groups: GroupedNavGroup[];
}

/**
 * Arranges the visible items into the sidebar's groups, in NAV_GROUPS order; empty groups never appear.
 * A one-item group is a direct link; a small role (FLAT_NAV_MAX items or fewer) gets a flat list.
 */
export function groupedNav(items: readonly NavItem[]): GroupedNav {
  const flat = items.length <= FLAT_NAV_MAX;
  const groups: GroupedNavGroup[] = [];
  for (const group of NAV_GROUPS) {
    const inGroup = items.filter((item) => item.group === group.id);
    if (inGroup.length === 0) continue;
    const sections = (Object.keys(NAV_SECTIONS) as NavSectionId[])
      .map((id) => ({ id, label: NAV_SECTIONS[id], items: inGroup.filter((item) => item.section === id) }))
      .filter((section) => section.items.length > 0);
    groups.push({ ...group, kind: flat || inGroup.length === 1 ? "direct" : "drill", items: inGroup, sections });
  }
  return { flat, groups };
}

/** The group that holds the current page, so its panel opens on load and on navigation (deep links). */
export function groupForPath(pathname: string, items: readonly NavItem[]): NavGroupId | null {
  const href = currentHref(pathname, items);
  return items.find((item) => item.href === href)?.group ?? null;
}
