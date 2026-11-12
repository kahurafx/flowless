"use server";

import { redirect } from "next/navigation";
import { clearSessionCookie, isOrgCode, portalApi, portalPath } from "@/data/portal/session";

/** Ends this session (or every session of the identity) and clears the cookie, whether or not the API call worked. */
export async function signOutAction(formData: FormData): Promise<void> {
  const orgCode = formData.get("orgCode");
  if (typeof orgCode !== "string" || !isOrgCode(orgCode)) return;
  const everywhere = formData.get("everywhere") === "1";
  try {
    await (await portalApi()).portal.signOut({ everywhere });
  } catch {
    // An ended session is already signed out; anything else must not keep the cookie alive on this device.
  }
  await clearSessionCookie(orgCode);
  redirect(portalPath(orgCode, "/sign-in"));
}
