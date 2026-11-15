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
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  href: string;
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
}

/** Who sees jobs at all (the Work Orders router turns everyone else away). */
const WORK_PERMISSIONS = ["work_orders:read", "work_orders:execute", "work_orders:assign", "work_orders:review", "work_orders:cancel"] as const;

// Specific labels, named for what is there (apple-design: wayfinding).
const NAV: readonly NavItem[] = [
  { href: "/", label: "Overview", icon: HomeIcon },
  { href: "/exceptions", label: "Exceptions", icon: InboxIcon, permission: "exceptions:read" },
  // Approvals is a kernel screen (K-05): any member may open it, and sees only requests they are involved in.
  { href: "/approvals", label: "Approvals", icon: BadgeCheckIcon },
  // The Accounts group (C-01 to C-12), kept together.
  { href: "/accounts", label: "Accounts", icon: UsersIcon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/customers", label: "Customers", icon: ContactRoundIcon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/applications", label: "Applications", icon: FilePlus2Icon, module: "accounts", permission: "accounts:read" },
  { href: "/accounts/data-quality", label: "Data quality", icon: DatabaseZapIcon, module: "accounts", permission: "accounts:read" },
  // The Tariffs group (T-01 to T-10): tariffs, categories, the charge catalog and invoice types.
  { href: "/tariffs", label: "Tariffs", icon: GaugeIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/categories", label: "Categories", icon: LayersIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/charges", label: "Charge catalog", icon: CoinsIcon, module: "tariffs", permission: "tariffs:read" },
  { href: "/tariffs/invoice-types", label: "Invoice types", icon: ReceiptTextIcon, module: "tariffs", permission: "tariffs:read" },
  // The Billing group (Phase 5): cycles first; metering and operations follow.
  { href: "/billing/cycles", label: "Billing cycles", icon: CalendarClockIcon, module: "billing", permission: "billing:read" },
  { href: "/billing/cases", label: "Revenue cases", icon: SirenIcon, module: "billing", permission: "billing:read" },
  // The Metering group (Phase 5): the meter register, readings with their review, visits, rounds and handovers.
  { href: "/metering/meters", label: "Meters", icon: RulerIcon, module: "metering", permission: "meters:read" },
  { href: "/metering/readings", label: "Readings", icon: ScanLineIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/visits", label: "Visits", icon: FootprintsIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/rounds", label: "Reading rounds", icon: RouteIcon, module: "metering", permission: "readings:read" },
  { href: "/metering/handovers", label: "Reading handovers", icon: ArrowLeftRightIcon, module: "metering", permission: "readings:read" },
  // Phase 9: reading disagreements are a Metering queue (customer readings against the reader's).
  { href: "/metering/disagreements", label: "Reading disagreements", icon: SplitIcon, module: "metering", permission: "readings:read" },
  // The Payments group (Phase 6): queue, suspense, manual receipts, claims, statement import, reconciliation.
  { href: "/payments", label: "Payments", icon: BanknoteIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/suspense", label: "Suspense", icon: MessageSquareWarningIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/receipts", label: "Manual receipts", icon: HandCoinsIcon, module: "payments", permission: "payments:receipt" },
  { href: "/payments/claims", label: "Payment claims", icon: LandmarkIcon, module: "payments", permission: "payments:read" },
  { href: "/payments/statements", label: "Statement import", icon: FileSpreadsheetIcon, module: "payments", permission: "payments:reverse" },
  { href: "/payments/reconciliation", label: "Reconciliation", icon: ScaleIcon, module: "payments", permission: "payments:read" },
  // The Communications group (Phase 7): messages, campaigns, wallet, fallback queue, templates, opt-outs.
  { href: "/communications", label: "Messages", icon: MessageSquareIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/campaigns", label: "Campaigns", icon: MegaphoneIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/wallet", label: "SMS wallet", icon: WalletIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/fallback", label: "Fallback queue", icon: PrinterIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/templates", label: "Message templates", icon: FileEditIcon, module: "communications", permission: "communications:read" },
  { href: "/communications/opt-outs", label: "Opt-outs", icon: BellOffIcon, module: "communications", permission: "communications:read" },
  // The Inventory group (Phase 10): items, stores, stock, movements, the meter register, valuation and material charges.
  { href: "/inventory", label: "Inventory items", icon: PackageIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/stores", label: "Stores and holders", icon: WarehouseIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/stock", label: "Stock", icon: BoxesIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/movements", label: "Stock movements", icon: ArrowRightLeftIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/serials", label: "Meter register", icon: RulerIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/valuation", label: "Stock valuation", icon: GaugeCircleIcon, module: "inventory", permission: "inventory:read" },
  { href: "/inventory/charges", label: "Material charges", icon: ReceiptTextIcon, module: "inventory", permission: "inventory:read" },
  // The Migration group (Phase 8): batches, cutover reconciliation, the no-baseline holds and the parallel run.
  { href: "/migration", label: "Data import", icon: ImportIcon, module: "migration", permission: "migration:read" },
  { href: "/migration/reconciliation", label: "Cutover reconciliation", icon: DatabaseBackupIcon, module: "migration", permission: "migration:read" },
  { href: "/migration/baseline", label: "No baseline", icon: RadarIcon, module: "migration", permission: "migration:read" },
  { href: "/migration/parallel-run", label: "Parallel run", icon: GitCompareIcon, module: "migration", permission: "migration:read" },
  // The Collections group (Phase 10): tasks, commitments, the disconnection list and its requests.
  { href: "/collections/tasks", label: "Collection tasks", icon: ListChecksIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/commitments", label: "Commitments", icon: HandshakeIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/disconnection", label: "Disconnection list", icon: PowerOffIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/requests", label: "Disconnection requests", icon: ArrowRightLeftIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/final-bills", label: "Final bill review", icon: FileCheckIcon, module: "collections", permission: "collections:read" },
  // The Customer portal group (Phase 9): branding and claim codes, and the complaint desk.
  { href: "/portal-admin", label: "Customer portal", icon: GlobeIcon, module: "portal", permission: "portal:manage" },
  { href: "/complaints", label: "Complaints", icon: MessageCircleWarningIcon, module: "portal", permission: "portal:manage" },
  // The Collections group (Phase 10): disputes, write-offs and waivers, debtor ageing.
  { href: "/collections/disputes", label: "Disputes", icon: GavelIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/write-offs", label: "Write-offs and waivers", icon: EraserIcon, module: "collections", permission: "collections:read" },
  { href: "/collections/ageing", label: "Debtor ageing", icon: HourglassIcon, module: "collections", permission: "collections:read" },
  // Integrations are a kernel screen (K-11): API keys and webhooks.
  { href: "/integrations/api-keys", label: "API keys", icon: KeyRoundIcon, permission: "integrations:manage" },
  { href: "/integrations/webhooks", label: "Webhooks", icon: WebhookIcon, permission: "integrations:manage" },
  // Work Orders shows at level basic or full: the Work Orders module or GIS (W-01).
  { href: "/work-orders", label: "Work orders", icon: ClipboardListIcon, anyModule: ["work-orders", "gis"], anyPermission: WORK_PERMISSIONS },
  { href: "/work-orders/reviews", label: "Job reviews", icon: ClipboardCheckIcon, anyModule: ["work-orders", "gis"], permission: "work_orders:review" },
  { href: "/work-orders/crews", label: "Crews", icon: UsersRoundIcon, module: "work-orders", anyPermission: WORK_PERMISSIONS },
  { href: "/map", label: "Network map", icon: MapPinnedIcon, module: "gis", permission: "gis:read" },
  { href: "/map/reconcile", label: "Pending changes", icon: GitMergeIcon, module: "gis", permission: "gis:post" },
  // Non-revenue water (Phase 11): the DMA water balances.
  { href: "/nrw", label: "Non-revenue water", icon: DropletsIcon, module: "nrw", permission: "nrw:read" },
  // Reports are a kernel screen (X-01): the API lists only those the member may run.
  { href: "/reports", label: "Reports", icon: BarChart3Icon, permission: "reports:read" },
  { href: "/settings/organization", label: "Organization", icon: SettingsIcon },
  { href: "/settings/areas", label: "Areas and routes", icon: MapIcon },
  { href: "/settings/accounts", label: "Accounts settings", icon: FileTextIcon, module: "accounts", permission: "settings:manage" },
  { href: "/settings/billing", label: "Billing settings", icon: SlidersHorizontalIcon, module: "billing", permission: "settings:manage" },
  { href: "/settings/metering", label: "Metering settings", icon: SlidersHorizontalIcon, module: "metering", permission: "settings:manage" },
  { href: "/settings/payments", label: "Payments settings", icon: SlidersHorizontalIcon, module: "payments", permission: "settings:manage" },
  { href: "/settings/payments/providers", label: "Payment providers", icon: CreditCardIcon, module: "payments", permission: "payments:configure" },
  { href: "/settings/communications", label: "Communications settings", icon: SlidersHorizontalIcon, module: "communications", permission: "settings:manage" },
  { href: "/settings/communications/providers", label: "SMS providers", icon: SmartphoneIcon, module: "communications", permission: "communications:configure" },
  { href: "/settings/inventory", label: "Inventory settings", icon: SlidersHorizontalIcon, module: "inventory", permission: "settings:manage" },
  { href: "/settings/nrw", label: "NRW settings", icon: SlidersHorizontalIcon, module: "nrw", permission: "settings:manage" },
  { href: "/settings/collections", label: "Collections settings", icon: SlidersHorizontalIcon, module: "collections", permission: "settings:manage" },
  { href: "/settings/portal", label: "Portal settings", icon: SlidersHorizontalIcon, module: "portal", permission: "settings:manage" },
  { href: "/settings/collections/disputes", label: "Dispute and write-off settings", icon: SlidersHorizontalIcon, module: "collections", permission: "settings:manage" },
  { href: "/settings/team", label: "Team and permissions", icon: ShieldCheckIcon, permission: "access:manage" },
  { href: "/settings/audit", label: "Audit log", icon: HistoryIcon, permission: "audit:read" },
  { href: "/settings/support", label: "Support access", icon: LifeBuoyIcon, permission: "access:manage" },
];

/**
 * Navigation is built from entitlements and the member's permissions, never hard-coded
 * per tenant (K-03, K-04, NF-32). Hiding is for wayfinding; procedures enforce access.
 */
export function navFor(entitlements: Entitlements, permissions: readonly Permission[]): NavItem[] {
  return NAV.filter(
    (item) =>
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
