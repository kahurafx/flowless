"use server";

import { runAction } from "@/data/run-action";
import { groupByOf } from "@/lib/collections-money-view";

/** The whole ageing as CSV (money in major units, text defused by the API). Nothing is written, so no refresh. */
export async function exportAgeingAction(input: { groupBy: string; asOf: string }) {
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) ? input.asOf : undefined;
  return runAction((api) => api.collections.ageing.export({ groupBy: groupByOf(input.groupBy), ...(asOf ? { asOf } : {}) }), { refresh: false });
}
