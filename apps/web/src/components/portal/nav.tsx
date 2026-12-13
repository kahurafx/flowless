"use client";

import Link from "next/link";
import {usePathname} from "next/navigation";
import {signOutAction} from "@/app/portal/[orgCode]/(app)/actions";
import {portalPath} from "@/lib/portal/paths";
import {t, type Key} from "@/lib/portal/i18n";
import type {Lang} from "@/lib/portal/format";
import {cn} from "@/lib/utils";
import {focusRing} from "./ui";
import {
    CreditCardIcon,
    FileTextIcon,
    GaugeIcon,
    HouseIcon, MenuIcon,
    MessageSquareWarningIcon,
    ReceiptIcon,
    ScrollTextIcon
} from "lucide-react";
import {useState} from "react";

const ITEMS: { href: string; key: Key; Icon: typeof HouseIcon }[] = [
    {href: "", key: "nav.home", Icon: HouseIcon},
    {href: "/bills", key: "nav.bills", Icon: FileTextIcon},
    {href: "/statements", key: "nav.statements", Icon: ScrollTextIcon},
    {href: "/payments", key: "nav.payments", Icon: ReceiptIcon},
    {href: "/pay", key: "nav.pay", Icon: CreditCardIcon},
    {href: "/readings", key: "nav.readings", Icon: GaugeIcon},
    {href: "/complaints", key: "nav.complaints", Icon: MessageSquareWarningIcon},
];

export function PortalNav({orgCode, lang, phone}: { orgCode: string; lang: Lang; phone: string }) {
    const pathname = usePathname();
    const [open, setOpen] = useState(false);

    return (
        <nav aria-label={t(lang, "app.nav")} className="px-4 pt-2 lg:w-56 lg:shrink-0 lg:px-0 lg:py-6 print:hidden">
            <button type="button" aria-expanded={open} aria-controls="portal-menu" onClick={() => setOpen(!open)} className={cn("flex min-h-11 items-center gap-2 rounded-full bg-card px-4 font-medium shadow-sm lg:hidden", focusRing)}>
                <MenuIcon aria-hidden className="size-5" />
                {t(lang, "app.nav")}
            </button>
            <div id="portal-menu" className={cn("mt-2 lg:mt-0 lg:block", open ? "block" : "hidden")}>
                <ul className="grid grid-cols-1 gap-1 min-[400px]:grid-cols-2 lg:grid-cols-1">
                    {ITEMS.map(({ href, key, Icon }) => {
                        const full = portalPath(orgCode, href);
                        const current = href === "" ? pathname === full : pathname === full || pathname.startsWith(`${full}/`);
                        return (
                            <li key={key}>
                                <Link href={full} onClick={() => setOpen(false)} aria-current={current ? "page" : undefined} className={cn("flex min-h-11 items-center gap-3 rounded-2xl px-3 text-base", focusRing, current ? "bg-card font-semibold shadow-sm" : "font-medium text-muted-foreground hover:bg-card hover:text-foreground")}>
                                    <Icon aria-hidden className="size-5 shrink-0" />
                                    {t(lang, key)}
                                </Link>
                            </li>
                        );
                    })}
                </ul>
                <form action={signOutAction} className="mt-2 flex flex-wrap items-center gap-x-4 px-3 text-sm text-muted-foreground lg:mt-8 lg:flex-col lg:items-start">
                    <input type="hidden" name="orgCode" value={orgCode} />
                    <span>{phone}</span>
                    <button type="submit" className={cn("min-h-11 font-medium text-foreground underline underline-offset-4", focusRing)}>{t(lang, "app.signOut")}</button>
                    <button type="submit" name="everywhere" value="1" className={cn("min-h-11 underline underline-offset-4", focusRing)}>{t(lang, "app.signOutEverywhere")}</button>
                </form>
            </div>
        </nav>
    );
}