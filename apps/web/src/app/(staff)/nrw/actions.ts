"use server";

import { runAction } from "@/data/run-action";
import { computeMessage } from "@/lib/nrw-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Computes the balance of one DMA for the default window (R-01). Idempotent: unchanged inputs keep the existing run, and the
 * message says which happened. The procedure checks the licence, `nrw:run` and the member's scope.
 */
export async function computeBalanceAction(dmaId: string) {
  if (!UUID.test(dmaId)) return { error: "That is not a DMA", data: undefined } as const;
  return runAction((api) => api.nrw.balance.compute({ dmaId }).then((r) => ({ message: computeMessage(r) })));
}
