import { notFound } from "next/navigation";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { listPeople, nameOf } from "./people";
import { getApi, requirePermission } from "./session";

/** Public API and webhooks (K-11): `integrations:manage`, a kernel screen with no licence. */
export async function getApiKeys() {
  const [session] = await Promise.all([requirePermission("integrations:manage"), connection()]);
  const { api } = await getApi();
  const [keys, people] = await Promise.all([api.integrations.apiKeys.list(), listPeople()]);
  return {
    keys: keys.map((k) => ({ ...k, createdBy: nameOf(people, k.createdByUserId) })),
    // A key can only carry permissions its creator holds, and never access, settings or integrations.
    mine: session.access.permissions.filter((p) => !p.startsWith("access:") && !p.startsWith("settings:") && !p.startsWith("integrations:")),
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
  };
}

export async function getWebhooks() {
  const [session] = await Promise.all([requirePermission("integrations:manage"), connection()]);
  const { api } = await getApi();
  const [endpoints, events] = await Promise.all([api.integrations.webhooks.list(), api.integrations.webhooks.eventTypes()]);
  return { endpoints, events, locale: session.organization.settings.locale, timeZone: session.organization.settings.timeZone };
}

export async function getWebhookPage(id: string, status: string | undefined) {
  const [session] = await Promise.all([requirePermission("integrations:manage"), connection()]);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const { api } = await getApi();
  const endpoints = await api.integrations.webhooks.list();
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) notFound();
  const filter = status === "pending" || status === "delivered" || status === "failed" ? status : undefined;
  const [deliveries, events] = await Promise.all([
    api.integrations.webhooks.deliveries.list({ endpointId: id, limit: 100, ...(filter ? { status: filter } : {}) }),
    api.integrations.webhooks.eventTypes(),
  ]);
  return { endpoint, deliveries, events, locale: session.organization.settings.locale, timeZone: session.organization.settings.timeZone };
}

export async function getDeliveryDetail(id: string) {
  await requirePermission("integrations:manage");
  const { api } = await getApi();
  return orNull(api.integrations.webhooks.deliveries.get({ id }));
}
