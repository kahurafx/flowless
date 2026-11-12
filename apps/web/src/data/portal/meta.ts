import type { Metadata } from "next";
import { t, type Key } from "@/lib/portal/i18n";
import { getLang } from "./session";

/** The page title in the chosen language (WCAG 2.4.2). The language cookie is request-time, so this defers with the shell. */
export async function portalTitle(key: Key): Promise<Metadata> {
  return { title: { absolute: t(await getLang(), key) } };
}
