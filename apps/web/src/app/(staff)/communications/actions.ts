"use server";

import { FALLBACK_ROUTES, TEMPLATE_LANGUAGES, type MessageChannel } from "@flowless/shared-types";
import { runAction } from "@/data/run-action";
import { getSession } from "@/data/session";
import { parseAmount } from "@/lib/money-input";

/*
 * Server actions for the Communications screens. Every change goes through the procedure, which
 * checks licence and permission; a refusal comes back as the dialog's message. Retries are safe in
 * the API (a retried message is the same message, a campaign re-run sends nothing twice, a top-up
 * reference is used once).
 */

export const retryMessageAction = async (messageId: string) => runAction((api) => api.communications.messages.retry({ messageId }).then(() => null));

export const resendMessageAction = async (input: { messageId: string; phone: string }) =>
  runAction((api) => api.communications.messages.resend({ messageId: input.messageId, ...(input.phone.trim() ? { phone: input.phone.trim() } : {}) }).then(() => null));

/* ---------- campaigns (N-03) ---------- */

export async function createCampaignAction(input: { kind: "bill_ready" | "reading_reminder"; name: string; cycleId: string; routeId: string; cycleDate: string }) {
  if (!input.name.trim()) return { error: "Give the campaign a name" } as const;
  if (input.kind === "bill_ready") {
    if (!input.cycleId) return { error: "Choose the billing cycle" } as const;
    return runAction((api) => api.communications.campaigns.create({ kind: "bill_ready", name: input.name.trim(), cycleId: input.cycleId }).then((r) => ({ id: r.id, expected: r.expected })));
  }
  if (!input.routeId) return { error: "Choose the route" } as const;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.cycleDate)) return { error: "Enter the cycle date" } as const;
  return runAction((api) => api.communications.campaigns.create({ kind: "reading_reminder", name: input.name.trim(), routeId: input.routeId, cycleDate: input.cycleDate }).then((r) => ({ id: r.id, expected: r.expected })));
}

export const runCampaignAction = async (campaignId: string) => runAction((api) => api.communications.campaigns.run({ campaignId }).then(() => null));
export const cancelCampaignAction = async (campaignId: string) => runAction((api) => api.communications.campaigns.cancel({ campaignId }).then(() => null));

/* ---------- wallet (N-05) ---------- */

export async function topUpAction(input: { amountText: string; reference: string; note: string }) {
  const { organization } = await getSession();
  const currency = organization.settings.currency;
  const amount = parseAmount(input.amountText, currency);
  if (amount === null) return { error: "Enter the amount as money, like 5000.00" } as const;
  if (!input.reference.trim()) return { error: "A reference is required (M-Pesa code or bank slip number)" } as const;
  return runAction((api) => api.communications.wallet.topUp({ amount, currency, reference: input.reference.trim(), note: input.note.trim() }).then((r) => ({ replayed: r.replayed })));
}

export const reconcileWalletAction = async () => runAction((api) => api.communications.wallet.reconcile().then((r) => ({ differences: r.filter((c) => !c.ok).length })));

/* ---------- fallback queue (N-04) ---------- */

export async function resolveFallbackAction(input: { ids: string[]; resolution: string }) {
  if (input.ids.length === 0) return { error: "Choose at least one entry" } as const;
  if (!input.resolution.trim()) return { error: "Say how it was handled" } as const;
  return runAction((api) => api.communications.fallback.resolve({ ids: input.ids, resolution: input.resolution.trim() }).then((r) => ({ resolved: r.resolved })));
}

/** The open entries of a route as CSV text for the browser to save. Reading resolves nothing. */
export async function printListAction(route: string) {
  const found = FALLBACK_ROUTES.find((r) => r === route);
  if (!found) return { error: "Unknown route" } as const;
  return runAction((api) => api.communications.fallback.printList({ route: found, limit: 2000 }).then((r) => ({ csv: r.csv, rows: r.rows.length })), { refresh: false });
}

/* ---------- templates (N-07) ---------- */

export const previewTemplateAction = async (input: { key: string; body: string }) => runAction((api) => api.communications.templates.preview({ key: input.key, body: input.body }), { refresh: false });

export async function saveTemplateAction(input: { key: string; language: string; channel: string; body: string; active: boolean; expectedVersion: number; note: string }) {
  const language = TEMPLATE_LANGUAGES.find((l) => l === input.language);
  if (!language) return { error: "Choose a language" } as const;
  if (!input.body.trim()) return { error: "Write the message" } as const;
  return runAction((api) =>
    api.communications.templates.save({ key: input.key, language, channel: input.channel as MessageChannel, body: input.body, active: input.active, expectedVersion: input.expectedVersion, note: input.note.trim() }).then(() => null),
  );
}

export const seedTemplatesAction = async () => runAction((api) => api.communications.templates.seedDefaults());

export const loadVersionsAction = async (templateId: string) => {
  const { getTemplateVersions } = await import("@/data/communications");
  return runAction(() => getTemplateVersions(templateId), { refresh: false });
};

/* ---------- opt-outs ---------- */

export async function addOptOutAction(input: { address: string; reason: string }) {
  if (!input.address.trim()) return { error: "Give the phone number" } as const;
  return runAction((api) => api.communications.optOuts.add({ channel: "sms", address: input.address.trim(), reason: input.reason.trim() }).then((r) => ({ created: r.created })));
}

export const liftOptOutAction = async (address: string) => runAction((api) => api.communications.optOuts.lift({ channel: "sms", address }).then(() => null));
