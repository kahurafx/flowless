"use server";

import { runAction } from "@/data/run-action";

/** Saves or removes (null) the signed-in member's own number (K-07). The procedure checks the number. */
export async function setMyPhoneAction(phone: string | null) {
  return runAction((api) => api.access.setMyPhone({ phone }));
}
