"use server";

import { refresh } from "next/cache";
import { billingAction } from "@/data/billing-run";
import { parseDial } from "@/lib/final-bill-review-view";

/*
 * Server actions for the final bill review (B-12). Issuing and skipping are Billing's own procedures; both are
 * idempotent (the final bill key is derived from the disconnection event, so a retry can never bill twice), and a
 * refusal comes back as the dialog's message. Bulk issue is the client calling `issueFinalAction` once per row.
 */

/** Issues one pending final bill. `dial` empty keeps the crew's dial; a typed one corrects it (the API keeps its own reading). */
export async function issueFinalAction(input: { id: string; dial: string; rollover: boolean }, options: { refresh?: boolean } = {}) {
  const dial = parseDial(input.dial);
  if (!dial.ok) return { error: dial.message } as const;
  return billingAction(
    (api) =>
      api.billing.finalBills
        .issue({ id: input.id, ...(dial.dial !== null ? { dial: dial.dial, rollover: input.rollover } : {}) })
        .then((r) => ({ replayed: r.replayed, documentId: "documentId" in r ? (r.documentId ?? null) : null })),
    { refresh: options.refresh !== false },
  );
}

/** One row of a bulk issue: the stored dial, no refresh until the whole batch is done. */
export async function issueStoredAction(input: { id: string }) {
  return issueFinalAction({ id: input.id, dial: "", rollover: false }, { refresh: false });
}

export async function bulkDoneAction() {
  refresh();
  return { error: null } as const;
}

/** Closes a pending item with no bill; the reason is kept. */
export async function skipFinalAction(input: { id: string; reason: string }) {
  if (!input.reason.trim()) return { error: "Say why the final bill is not being issued" } as const;
  return billingAction((api) => api.billing.finalBills.skip({ id: input.id, reason: input.reason.trim() }).then((r) => ({ replayed: r.replayed })));
}
