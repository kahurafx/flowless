"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOutAction } from "@/app/portal/[orgCode]/(app)/actions";
import { portalPath } from "@/lib/portal/paths";
import { t, type Key } from "@/lib/portal/i18n";
import type { Lang } from "@/lib/portal/format";
import { cn } from "@/lib/utils";
import { focusRing } from "./ui";

const ITEMS: { href: string; key: Key }[] = [
  { href: "", key: "nav.home" },
  { href: "/bills", key: "nav.bills" },
  { href: "/statements", key: "nav.statements" },
  { href: "/payments", key: "nav.payments" },
  { href: "/pay", key: "nav.pay" },
  { href: "/readings", key: "nav.readings" },
  { href: "/complaints", key: "nav.complaints" },
];

/** The main menu: wraps instead of scrolling sideways (reflow at 320px), marks the current page for screen readers and by an underline. */
export function PortalNav({ orgCode, lang, phone }: { orgCode: string; lang: Lang; phone: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label={t(lang, "app.nav")} className="border-b bg-card print:hidden">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-2 py-1">
        <ul className="flex flex-wrap">
          {ITEMS.map(({ href, key }) => {
            const full = portalPath(orgCode, href);
            const current = href === "" ? pathname === full : pathname === full || pathname.startsWith(`${full}/`);
            return (
              <li key={key}>
                <Link
                  href={full}
                  aria-current={current ? "page" : undefined}
                  className={cn("inline-flex min-h-11 items-center px-3 text-base font-medium underline-offset-8", focusRing, current ? "underline decoration-2" : "text-muted-foreground hover:text-foreground")}
                >
                  {t(lang, key)}
                </Link>
              </li>
            );
          })}
        </ul>
        <form action={signOutAction} className="flex flex-wrap items-center gap-x-4 px-3 pb-1 text-sm text-muted-foreground">
          <input type="hidden" name="orgCode" value={orgCode} />
          <span>{phone}</span>
          <button type="submit" className={cn("min-h-11 font-medium text-foreground underline underline-offset-4", focusRing)}>
            {t(lang, "app.signOut")}
          </button>
          <button type="submit" name="everywhere" value="1" className={cn("min-h-11 text-foreground underline underline-offset-4", focusRing)}>
            {t(lang, "app.signOutEverywhere")}
          </button>
        </form>
      </div>
    </nav>
  );
}
