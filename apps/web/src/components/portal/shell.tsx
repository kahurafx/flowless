import { notFound } from "next/navigation";
import type { CSSProperties, ReactNode } from "react";
import { setLanguageAction } from "@/app/portal/language-action";
import { getLang, isOrgCode, portalApi } from "@/data/portal/session";
import { portalColors } from "@/lib/portal/contrast";
import { errorKind } from "@/lib/portal/errors";
import { LANGS } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { focusRing } from "./ui";

/** Sets the document language for the chosen language (the root layout is shared with the staff app and says "en"). */
const lang = (value: string) => `document.documentElement.lang=${JSON.stringify(value)}`;

/**
 * The branded frame of every portal page: skip link, header with the organization's name and logo, a
 * language switch that works without scripts, the page, and support contacts and terms. The organization's
 * colours pass through `portalColors`, which falls back to the neutral palette when text on them would
 * fail WCAG AA (NF-42).
 */
export async function PortalShell({ params, children }: { params: Promise<{ orgCode: string }>; children: ReactNode }) {
  const { orgCode } = await params;
  if (!isOrgCode(orgCode)) notFound();
  const [language, api] = [await getLang(), await portalApi()];
  const branding = await api.portal.public.branding({ orgCode }).catch((error: unknown) => {
    if (errorKind(error) === "not_found") notFound();
    throw error;
  });
  const colors = portalColors(branding.primaryColor, branding.accentColor);
  const vars = {
    "--portal-brand": colors.brand,
    "--portal-brand-text": colors.brandText,
    "--portal-accent": colors.accent ?? "transparent",
  } as CSSProperties;

  return (
    <div lang={language} style={vars} className="flex min-h-svh flex-col bg-background text-foreground">
      <script dangerouslySetInnerHTML={{ __html: lang(language) }} />
      <a href="#main" className={`sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-card focus:px-4 focus:py-3 focus:text-base focus:font-medium ${focusRing}`}>
        {t(language, "app.skip")}
      </a>
      <header className="bg-[var(--portal-brand)] text-[var(--portal-brand-text)] print:hidden">
        <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <p className="flex min-w-0 items-center gap-3 text-lg font-semibold">
            {branding.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- an organization-provided https URL; the optimizer would proxy it
              <img src={branding.logoUrl} alt="" width={36} height={36} referrerPolicy="no-referrer" className="size-9 shrink-0 rounded bg-white object-contain" />
            ) : null}
            <span className="truncate">{branding.displayName}</span>
          </p>
          <form action={setLanguageAction} aria-label={t(language, "app.language")} className="flex shrink-0 gap-1">
            {LANGS.map((code) => (
              <button
                key={code}
                name="lang"
                value={code}
                lang={code}
                aria-pressed={code === language}
                className={`min-h-11 min-w-11 rounded-lg px-3 text-base font-medium underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--portal-brand)] ${code === language ? "underline" : "opacity-90 hover:underline"}`}
              >
                <span aria-hidden>{code.toUpperCase()}</span>
                <span className="sr-only">{t(code, code === "en" ? "app.lang.en" : "app.lang.sw")}</span>
              </button>
            ))}
          </form>
        </div>
        <div aria-hidden className="h-1 bg-[var(--portal-accent)]" />
      </header>
      {children}
      <footer className="mt-auto border-t bg-card print:hidden">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 py-5 text-sm text-muted-foreground">
          {branding.supportPhone || branding.supportEmail ? (
            <p>
              <span className="font-medium text-foreground">{t(language, "app.footer.help")}</span>{" "}
              {branding.supportPhone ? (
                <a className={`inline-flex min-h-11 items-center underline ${focusRing}`} href={`tel:${branding.supportPhone.replace(/[^\d+]/g, "")}`}>
                  {branding.supportPhone}
                </a>
              ) : null}{" "}
              {branding.supportEmail ? (
                <a className={`inline-flex min-h-11 items-center underline ${focusRing}`} href={`mailto:${branding.supportEmail}`}>
                  {branding.supportEmail}
                </a>
              ) : null}
            </p>
          ) : null}
          {branding.termsText ? (
            <details>
              <summary className={`min-h-11 cursor-pointer py-2 font-medium text-foreground ${focusRing}`}>{t(language, "app.footer.terms")}</summary>
              <p className="whitespace-pre-line pt-2">{branding.termsText}</p>
            </details>
          ) : null}
        </div>
      </footer>
    </div>
  );
}
