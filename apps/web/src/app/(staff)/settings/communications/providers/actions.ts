"use server";

import { SMS_PROVIDERS } from "@flowless/shared-types";
import { runAction } from "@/data/run-action";
import { smsCallbackUrls, smsCredentialsFromForm } from "@/lib/communications-view";

/*
 * SMS provider credentials (N-02, NF-04). The procedures never return a stored value, only masks;
 * the callback addresses are built here from the token the procedure returns once (the first save
 * or a rotation) and handed to the dialog to show and copy. Nothing is logged.
 */

const providerOf = (value: string) => SMS_PROVIDERS.find((p) => p === value);

/** Where providers reach this deployment. */
const publicBase = () => (process.env.COMMUNICATIONS_CALLBACK_BASE_URL ?? process.env.PAYMENTS_CALLBACK_BASE_URL ?? process.env.BETTER_AUTH_URL ?? "http://localhost:3000").replace(/\/$/, "");

type Failed = { error: string; data?: undefined };

export async function saveSmsCredentialsAction(input: { provider: string; form: Record<string, string>; expectedVersion: number; reason: string }) {
  const provider = providerOf(input.provider);
  if (!provider) return { error: "Unknown provider" } as Failed;
  const built = smsCredentialsFromForm(provider, input.form);
  if (!built.ok) return { error: built.problems.join(". ") } as Failed;
  return runAction((api) =>
    api.communications.providers.set({ provider, credentials: built.value, expectedVersion: input.expectedVersion, reason: input.reason.trim() }).then((r) => ({
      urls: r.callbackToken ? smsCallbackUrls(provider, publicBase(), r.callbackToken) : null,
    })),
  );
}

export async function setSmsProviderEnabledAction(input: { provider: string; enabled: boolean }) {
  const provider = providerOf(input.provider);
  if (!provider) return { error: "Unknown provider" } as Failed;
  return runAction((api) => api.communications.providers.setEnabled({ provider, enabled: input.enabled, reason: "" }).then(() => null));
}

export async function rotateSmsCallbackAction(provider: string) {
  const p = providerOf(provider);
  if (!p) return { error: "Unknown provider" } as Failed;
  return runAction((api) => api.communications.providers.rotateCallbackSecret({ provider: p, reason: "Rotated from the settings page" }).then((r) => ({ urls: smsCallbackUrls(p, publicBase(), r.callbackToken) })));
}
