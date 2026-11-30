import { notFound } from "next/navigation";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { getHierarchy } from "./hierarchy";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { channelOf, purposeOf, routeOf, stateOf } from "@/lib/communications-view";
import { recipientView } from "@/lib/staff-names";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Communications licensed and `communications:read`; acting needs `:send` or `:configure`, which the buttons check and the procedures enforce. */
export const requireCommunications = () => requireModule("communications", "communications:read");

const holds = (session: Awaited<ReturnType<typeof requireCommunications>>, p: string) => session.access.permissions.some((x) => x === p);

function frame(session: Awaited<ReturnType<typeof requireCommunications>>) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    currency: session.organization.settings.currency,
    can: { send: holds(session, "communications:send"), configure: holds(session, "communications:configure") },
  };
}

/** Names staff recipients from the member list, as far as the viewer may read it (N-07). */
async function recipients(session: Awaited<ReturnType<typeof requireCommunications>>) {
  const people = await listPeople();
  const viewer = { permissions: session.access.permissions, names: new Map(people.map((p) => [p.id, p.name])) };
  return (message: { recipient: string; recipientUserId: string | null }) => recipientView(message, viewer);
}

/** Messages, newest first, filtered by state, channel and purpose (N-01). */
export async function listMessageQueue(params: { state?: string | undefined; channel?: string | undefined; purpose?: string | undefined; campaign?: string | undefined }) {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  const state = stateOf(params.state);
  const channel = channelOf(params.channel);
  const purpose = purposeOf(params.purpose);
  const messages = await api.communications.messages.list({
    limit: 100,
    ...(state ? { statuses: [state] } : {}),
    ...(channel ? { channels: [channel] } : {}),
    ...(purpose ? { purposes: [purpose] } : {}),
    ...(params.campaign && UUID.test(params.campaign) ? { campaignId: params.campaign } : {}),
  });
  const to = await recipients(session);
  return { messages: messages.map((m) => ({ ...m, to: to(m) })), ...frame(session) };
}

/** One message with its body and provider receipts. */
export async function getMessagePage(id: string) {
  await connection();
  const session = await requireCommunications();
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const detail = await orNull(api.communications.messages.get({ messageId: id }));
  if (!detail) notFound();
  const to = await recipients(session);
  return { ...detail, to: to(detail.message), ...frame(session) };
}
export type MessagePage = Awaited<ReturnType<typeof getMessagePage>>;

export async function listCampaigns() {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  const [campaigns, options] = await Promise.all([api.communications.campaigns.list({ limit: 100 }), campaignOptions(session)]);
  return { campaigns, options, ...frame(session) };
}

/** What a campaign can be made for: billing cycles (Billing licensed) and routes (Metering licensed). */
async function campaignOptions(session: Awaited<ReturnType<typeof requireCommunications>>) {
  const { api } = await getApi();
  const licensed = session.organization.entitlements;
  const [hierarchy, cycles] = await Promise.all([
    getHierarchy(),
    licensed.includes("billing") && holds(session, "billing:read") ? api.billing.cycles.list({ limit: 100 }) : Promise.resolve([]),
  ]);
  const routeName = new Map(hierarchy.routes.map((r) => [r.id, r.name]));
  return {
    billing: licensed.includes("billing") && holds(session, "billing:read"),
    metering: licensed.includes("metering"),
    cycles: cycles.map((c) => ({ value: c.id, label: `${routeName.get(c.routeId) ?? c.routeId.slice(0, 8)}, ${c.period}` })),
    routes: hierarchy.routes.filter((r) => !r.archivedAt).map((r) => ({ value: r.id, label: r.name })),
  };
}
export type CampaignOptions = Awaited<ReturnType<typeof campaignOptions>>;

/** A campaign with its counts and every expected account without a message on its way, each with its reason (N-03). */
export async function getCampaignPage(id: string, offset: number) {
  await connection();
  const session = await requireCommunications();
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const limit = 100;
  const view = await orNull(api.communications.campaigns.get({ campaignId: id, limit, offset }));
  if (!view) notFound();
  const routes = view.campaign.audience.kind === "reading_reminder" ? (await getHierarchy()).routes : [];
  const audience = view.campaign.audience;
  return { ...view, limit, offset, routeName: audience.kind === "reading_reminder" ? (routes.find((r) => r.id === audience.routeId)?.name ?? null) : null, ...frame(session) };
}
export type CampaignPage = Awaited<ReturnType<typeof getCampaignPage>>;

/** The wallet: a balance per currency, the newest ledger entries and the thresholds in force (N-05). */
export async function getWallet(currency: string | undefined) {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  const [balances, ledger, settings, people] = await Promise.all([
    api.communications.wallet.balance(),
    api.communications.wallet.ledger({ limit: 100, ...(currency && /^[A-Z]{3}$/.test(currency) ? { currency } : {}) }),
    holds(session, "settings:manage") ? api.config.list() : Promise.resolve([]),
    listPeople(),
  ]);
  const threshold = settings.find((s) => s.key === "communications.wallet")?.value as { lowBalanceThreshold?: number; currency?: string; varianceTolerance?: number } | undefined;
  return {
    balances,
    ledger: ledger.map((e) => ({ ...e, actor: nameOf(people, e.actorUserId) })),
    threshold: threshold ?? null,
    ...frame(session),
  };
}

/** The fallback queue by route (N-04). */
export async function getFallbackQueue(params: { route?: string | undefined; state?: string | undefined }) {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  const route = routeOf(params.route);
  const state = params.state === "resolved" || params.state === "all" ? params.state : "open";
  const entries = await api.communications.fallback.list({ limit: 300, state, ...(route ? { route } : {}) });
  const counts = await Promise.all((["portal", "email", "print", "technician"] as const).map(async (r) => [r, (await api.communications.fallback.list({ limit: 500, state: "open", route: r })).length] as const));
  return { entries, state, counts: Object.fromEntries(counts), now: new Date(), ...frame(session) };
}

/** The template catalogue with what is saved, per key, language and channel (N-07). */
export async function getTemplates() {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  const [catalog, saved] = await Promise.all([api.communications.templates.catalog(), api.communications.templates.list()]);
  return { catalog, saved, ...frame(session) };
}

export async function getTemplateVersions(templateId: string) {
  await requireCommunications();
  const { api } = await getApi();
  const [versions, people] = await Promise.all([api.communications.templates.versions({ templateId }), listPeople()]);
  return versions.map((v) => ({ id: v.id, version: v.version, body: v.body, note: v.note, active: v.active, at: v.createdAt.toISOString(), by: nameOf(people, v.createdByUserId) }));
}

export async function listOptOuts(active: boolean) {
  await connection();
  const session = await requireCommunications();
  const { api } = await getApi();
  return { optOuts: await api.communications.optOuts.list({ active, limit: 300 }), active, ...frame(session) };
}

/** Provider credentials as masks only (N-02). */
export async function getSmsProviders() {
  await connection();
  const session = await requireModule("communications", "communications:configure");
  const { api } = await getApi();
  return { providers: await api.communications.providers.list(), ...frame(session) };
}
