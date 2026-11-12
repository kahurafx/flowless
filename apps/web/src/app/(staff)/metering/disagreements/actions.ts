"use server";

import { runAction } from "@/data/run-action";

/*
 * Resolving a reading disagreement (M-03, M-11). Each one needs `readings:approve` and a reason of a few words;
 * the procedures check both again. Resolving the same way twice returns the first answer. Accepting the customer's
 * reading raises a billing correction when the period was billed; it is posted from the account page, not here.
 */

const reasonOf = (reason: string) => reason.trim();
const tooShort = (reason: string) => reasonOf(reason).length < 3;

export async function confirmStaffAction(input: { id: string; reason: string }) {
  if (tooShort(input.reason)) return { error: "Say why (at least a few words)" } as const;
  return runAction((api) => api.metering.disagreements.confirmStaff({ id: input.id, reason: reasonOf(input.reason) }).then((r) => ({ billed: r.billed })));
}

export async function acceptCustomerAction(input: { id: string; reason: string }) {
  if (tooShort(input.reason)) return { error: "Say why (at least a few words)" } as const;
  return runAction((api) => api.metering.disagreements.acceptCustomer({ id: input.id, reason: reasonOf(input.reason) }).then((r) => ({ billed: r.billed })));
}

export async function requestRereadAction(input: { id: string; reason: string; assignToUserId: string }) {
  if (tooShort(input.reason)) return { error: "Say what the reader should check (at least a few words)" } as const;
  return runAction((api) => api.metering.disagreements.requestReread({ id: input.id, reason: reasonOf(input.reason), ...(input.assignToUserId ? { assignToUserId: input.assignToUserId } : {}) }).then(() => null));
}
