"use server";

import { PAYMENT_PROVIDERS } from "@flowless/db/schema/payments";
import { runAction } from "@/data/run-action";
import { callbackUrls, credentialsFromForm } from "@/lib/payments-view";

/*
 * Provider credentials (P-11, NF-04). The procedures never return a stored value, only masks;
 * the callback URL is built here from the token the procedure returns once (on the first save or
 * a rotation) and handed to the dialog to show and copy. Nothing is logged.
 */

const providerOf = (value: string) => PAYMENT_PROVIDERS.find((p) => p === value);

/** Where providers reach this deployment (the same rule the STK push uses for its callback). */
const publicBase = () => (process.env.PAYMENTS_CALLBACK_BASE_URL ?? process.env.BETTER_AUTH_URL ?? "http://localhost:3000").replace(/\/$/, "");

export async function saveCredentialsAction(input: { provider: string; form: Record<string, string>; expectedVersion: number; reason: string }) {
  const provider = providerOf(input.provider);
  if (!provider) return { error: "Unknown provider" } as { error: string; data?: undefined };
  const built = credentialsFromForm(provider, input.form);
  if (!built.ok) return { error: built.problems.join(". ") } as { error: string; data?: undefined };
  return runAction((api) =>
    api.payments.credentials.set({ provider, credentials: built.value, expectedVersion: input.expectedVersion, reason: input.reason.trim() }).then((r) => ({
      urls: r.callbackToken ? callbackUrls(provider, publicBase(), r.callbackToken) : null,
    })),
  );
}

export async function setProviderEnabledAction(input: { provider: string; enabled: boolean }) {
  const provider = providerOf(input.provider);
  if (!provider) return { error: "Unknown provider" } as { error: string; data?: undefined };
  return runAction((api) => api.payments.credentials.setEnabled({ provider, enabled: input.enabled, reason: "" }).then(() => null));
}

export async function rotateCallbackAction(provider: string) {
  const p = providerOf(provider);
  if (!p) return { error: "Unknown provider" } as { error: string; data?: undefined };
  return runAction((api) => api.payments.credentials.rotateCallbackSecret({ provider: p, reason: "Rotated from the settings page" }).then((r) => ({ urls: callbackUrls(p, publicBase(), r.callbackToken) })));
}
