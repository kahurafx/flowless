"use client";

import { MoonIcon, SunIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Lang } from "@/lib/portal/format";
import { focusRing } from "./ui";

const KEY = "portal-theme";

/** Runs before paint so dark mode doesn't flash light. */
export const THEME_SCRIPT = `try{var s=localStorage.getItem("${KEY}");document.currentScript.parentElement.classList.toggle("dark",s?s==="dark":matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}`;

export function ThemeToggle({ lang }: { lang: Lang }) {
    const ref = useRef<HTMLButtonElement>(null);
    const [dark, setDark] = useState(false);
    const apply = (next: boolean) => ref.current?.closest("[data-portal]")?.classList.toggle("dark", next);

    useEffect(() => {
        const query = window.matchMedia("(prefers-color-scheme: dark)");
        const root = ref.current?.closest("[data-portal]");
        const sync = () => {
            let saved: string | null = null;
            try { saved = localStorage.getItem(KEY); } catch {}
            const next = saved ? saved === "dark" : query.matches;
            root?.classList.toggle("dark", next);
            setDark(next);
        };
        // Paper is always light.
        const beforePrint = () => root?.classList.remove("dark");
        sync();
        query.addEventListener("change", sync);
        window.addEventListener("beforeprint", beforePrint);
        window.addEventListener("afterprint", sync);
        return () => {
            query.removeEventListener("change", sync);
            window.removeEventListener("beforeprint", beforePrint);
            window.removeEventListener("afterprint", sync);
        };
    }, []);

    return (
        <button
            ref={ref}
            type="button"
            aria-pressed={dark}
            aria-label={lang === "sw" ? "Hali ya giza" : "Dark mode"}
            className={`flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-card ${focusRing}`}
            onClick={() => {
                apply(!dark);
                setDark(!dark);
                try { localStorage.setItem(KEY, dark ? "light" : "dark"); } catch {}
            }}
        >
            {dark ? <SunIcon aria-hidden className="size-5" /> : <MoonIcon aria-hidden className="size-5" />}
        </button>
    );
}