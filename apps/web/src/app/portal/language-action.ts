"use server";

import { cookies } from "next/headers";
import { refresh } from "next/cache";
import { LANG_COOKIE } from "@/data/portal/session";
import { isLang } from "@/lib/portal/format";

/** The language switch: a cookie (not a secret, not HttpOnly-sensitive), then the page re-renders in place. */
export async function setLanguageAction(formData: FormData): Promise<void> {
  const lang = formData.get("lang");
  if (!isLang(lang)) return;
  (await cookies()).set(LANG_COOKIE, lang, { sameSite: "lax", path: "/", maxAge: 365 * 24 * 60 * 60, secure: process.env.NODE_ENV !== "development" });
  refresh();
}
