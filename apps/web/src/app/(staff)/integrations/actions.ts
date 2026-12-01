"use server";

import { runAction } from "@/data/run-action";
import { getSession } from "@/data/session";
import { expiryFromDate, rateLimitFrom } from "@/lib/payments-view";

/*
 * K-11 management actions. Secrets (an API token, a signing secret) are returned to the dialog
 * once, on creation or rotation, and are never stored or logged here.
 */

export async function createApiKeyAction(input: { name: string; permissions: string[]; expiry: string; rateLimit: string }) {
  if (!input.name.trim()) return { error: "Give the key a name" } as const;
  if (input.permissions.length === 0) return { error: "Choose at least one permission" } as const;
  const { organization } = await getSession();
  const expiry = expiryFromDate(input.expiry, new Date(), organization.settings.timeZone);
  if (!expiry.ok) return { error: expiry.problem } as const;
  const rate = rateLimitFrom(input.rateLimit);
  if (rate === null) return { error: "The rate limit is a whole number of requests a minute, from 1 to 10000" } as const;
  return runAction((api) =>
    api.integrations.apiKeys.create({ name: input.name.trim(), permissions: input.permissions as never, rateLimitPerMinute: rate, ...(expiry.value ? { expiresAt: expiry.value } : {}) }).then((r) => ({ token: r.token, prefix: r.key.prefix })),
  );
}

export const revokeApiKeyAction = async (id: string) => runAction((api) => api.integrations.apiKeys.revoke({ id }).then(() => null));

export async function createWebhookAction(input: { url: string; description: string; eventTypes: string[] }) {
  if (!input.url.trim()) return { error: "Enter the URL" } as const;
  if (input.eventTypes.length === 0) return { error: "Choose at least one event" } as const;
  return runAction((api) => api.integrations.webhooks.create({ url: input.url.trim(), description: input.description.trim(), eventTypes: input.eventTypes }).then((r) => ({ id: r.endpoint.id, secret: r.secret })));
}

export async function updateWebhookAction(input: { id: string; url: string; description: string; eventTypes: string[] }) {
  if (input.eventTypes.length === 0) return { error: "Choose at least one event" } as const;
  return runAction((api) => api.integrations.webhooks.update({ id: input.id, url: input.url.trim(), description: input.description.trim(), eventTypes: input.eventTypes }).then(() => null));
}

export const pauseWebhookAction = async (id: string) => runAction((api) => api.integrations.webhooks.pause({ id }).then(() => null));
export const resumeWebhookAction = async (id: string) => runAction((api) => api.integrations.webhooks.resume({ id }).then(() => null));
export const rotateWebhookSecretAction = async (id: string) => runAction((api) => api.integrations.webhooks.rotateSecret({ id }).then((r) => ({ secret: r.secret })));
export const testWebhookAction = async (id: string) => runAction((api) => api.integrations.webhooks.test({ id }).then(() => null));
export const redeliverAction = async (id: string) => runAction((api) => api.integrations.webhooks.deliveries.redeliver({ id }).then(() => null));
