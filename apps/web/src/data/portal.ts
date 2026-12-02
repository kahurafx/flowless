import { filterComplaints, sortComplaints } from "@/lib/complaint-list";
import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { accountLabels } from "./account-labels";
import { listPeople } from "./people";
import { getApi, requireModule } from "./session";
import { complaintStatusOf } from "@/lib/portal-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Portal licensed and `portal:manage`. The portal's staff procedures work on the whole organization, so a member whose
 * access is limited to some areas or routes is turned away here (not found) instead of meeting a refusal on every call.
 */
export async function requirePortalAdmin() {
  const session = await requireModule("portal", "portal:manage");
  if (session.access.scope.kind !== "all") notFound();
  return session;
}

type PortalSession = Awaited<ReturnType<typeof requirePortalAdmin>>;
const holds = (session: PortalSession, p: string) => session.access.permissions.some((x) => x === p);

function frame(session: PortalSession) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    can: { settings: holds(session, "settings:manage"), accountsRead: holds(session, "accounts:read") },
  };
}

/** The address customers open to sign in, built from the request's own host so it is right in every environment. */
async function originOf(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (!host) return process.env.BETTER_AUTH_URL ?? "";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${proto}://${host}`;
}

/** The branding editor, the sign-in address and a customer search for claim codes and linked phones (U-01). */
export async function getPortalAdmin(params: { q?: string | undefined }) {
  await connection();
  const session = await requirePortalAdmin();
  const { api } = await getApi();
  const q = params.q?.trim();
  const [branding, customers, origin] = await Promise.all([api.portal.branding.get(), q ? api.accounts.customers.search({ q, limit: 25 }) : Promise.resolve([]), originOf()]);
  return {
    branding,
    organization: { name: session.organization.name, code: session.organization.code },
    origin,
    customers,
    searched: Boolean(q),
    ...frame(session),
  };
}

/** One customer's claim codes (never the code itself) and portal identities. */
export async function getPortalCustomer(customerId: string) {
  await connection();
  const session = await requirePortalAdmin();
  if (!UUID.test(customerId)) notFound();
  const { api } = await getApi();
  const customer = await orNull(api.accounts.customers.get({ id: customerId }));
  if (!customer) notFound();
  const [claims, identities, people, origin] = await Promise.all([api.portal.claims.list({ customerId }), api.portal.identities.list({ customerId }), listPeople(), originOf()]);
  return {
    customer,
    claims,
    identities,
    origin,
    orgCode: session.organization.code,
    orgName: session.organization.name,
    people,
    ...frame(session),
  };
}
export type PortalCustomerPage = Awaited<ReturnType<typeof getPortalCustomer>>;

/** The complaint desk list. The API filters by status, assignee, unassigned and overdue; category is filtered here. */
export async function listComplaintDesk(params: { status?: string | undefined; category?: string | undefined; assignee?: string | undefined; overdue?: string | undefined; q?: string | undefined; sort?: string | undefined }) {
  await connection();
  const session = await requirePortalAdmin();
  const { api } = await getApi();
  const status = complaintStatusOf(params.status);
  const assignee = params.assignee && UUID.test(params.assignee) ? params.assignee : undefined;
  const [rows, settings, people] = await Promise.all([
    api.portal.complaintDesk.list({
      limit: 200,
      ...(status ? { status } : {}),
      ...(assignee ? { assigneeUserId: assignee } : {}),
      ...(params.assignee === "none" ? { unassigned: true } : {}),
      ...(params.overdue === "1" ? { overdue: true } : {}),
    }),
    // Reading settings needs settings:manage, which a clerk with portal:manage lacks: without it, categories show by key.
    holds(session, "settings:manage") ? api.config.list() : Promise.resolve([]),
    listPeople(),
  ]);
  const categories = readCategories(settings.find((s) => s.key === "portal.complaints")?.value);
  const inCategory = params.category ? rows.filter((r) => r.category === params.category) : rows;
  const labels = await accountLabels(inCategory.flatMap((r) => (r.accountId ? [r.accountId] : [])));
  const matched = filterComplaints(inCategory, params.q, (r) => (r.accountId ? labels.get(r.accountId)?.number : undefined));
  const shown = sortComplaints(matched, params.sort === "oldest" ? "oldest" : "newest");
  return { rows: shown, categories, people, accountNumbers: Object.fromEntries([...labels].map(([id, l]) => [id, l.number])), myId: session.user.id, ...frame(session) };
}

function readCategories(value: unknown): { key: string; label: string }[] {
  const list = typeof value === "object" && value !== null ? (value as { categories?: unknown }).categories : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c) => (typeof c === "object" && c !== null && typeof (c as { key?: unknown }).key === "string" ? [{ key: (c as { key: string }).key, label: String((c as { label?: unknown }).label ?? (c as { key: string }).key) }] : []));
}

/** One complaint with its timeline; the customer's name and account number are resolved for display. */
export async function getComplaintPage(id: string) {
  await connection();
  const session = await requirePortalAdmin();
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const complaint = await orNull(api.portal.complaintDesk.get({ id }));
  if (!complaint) notFound();
  // Phase 10: a complaint can carry on into a dispute case (Collections), and its photos have staff download links.
  const holdsPermission = (p: string) => session.access.permissions.some((x) => x === p);
  const collections = session.organization.entitlements.includes("collections") && holdsPermission("collections:read");
  const [settings, people, labels, photos, disputes] = await Promise.all([
    holds(session, "settings:manage") ? api.config.list() : Promise.resolve([]),
    listPeople(),
    accountLabels(complaint.accountId ? [complaint.accountId] : []),
    api.portal.complaintDesk.photos({ id }).catch(() => []),
    collections && complaint.accountId ? api.collections.disputes.list({ accountId: complaint.accountId, open: true, limit: 50 }).catch(() => []) : Promise.resolve([]),
  ]);
  const categories = readCategories(settings.find((s) => s.key === "portal.complaints")?.value);
  return {
    complaint,
    categoryLabel: categories.find((c) => c.key === complaint.category)?.label ?? complaint.category,
    accountNumber: complaint.accountId ? (labels.get(complaint.accountId)?.number ?? null) : null,
    people,
    photos,
    collections: { licensed: collections, canOpen: collections && holdsPermission("collections:manage"), disputes: disputes.map((d) => ({ id: d.id, reference: d.reference, billNumber: d.billNumber, period: d.period })) },
    myId: session.user.id,
    ...frame(session),
  };
}
