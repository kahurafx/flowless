import type { ReactNode } from "react";
import type { Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { Card, PageTitle } from "./ui";

/** A page for a module the utility has not switched on (the API answers not found); the rest of the portal keeps working. */
export function Unavailable({ lang, title }: { lang: Lang; title: string }) {
  return (
    <>
      <PageTitle>{title}</PageTitle>
      <Card>
        <h2 className="text-lg font-semibold">{t(lang, "app.unavailable.title")}</h2>
        <p className="mt-1 text-base text-muted-foreground">{t(lang, "app.unavailable.body")}</p>
      </Card>
    </>
  );
}

/** Wraps a table so it scrolls inside itself instead of making the page scroll sideways (reflow). */
export function TableFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="overflow-x-auto rounded-xl border bg-card outline-none focus-visible:ring-3 focus-visible:ring-ring">
      {children}
    </div>
  );
}
