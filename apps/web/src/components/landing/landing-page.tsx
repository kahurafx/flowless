import { ArrowRightIcon, DropletsIcon, GaugeIcon, MessageSquareWarningIcon, SmartphoneIcon } from "lucide-react";
import Link from "next/link";
import { LANDING_COPY, LANDING_PATH, ORG_CODE_PATTERN, type LandingLang } from "@/lib/landing-content";

// Static by construction (U-04): a server component with no data, session, cookies or headers.
// landing-page.test.ts enforces that nothing server-side is imported here.

const icons = { pay: SmartphoneIcon, readings: GaugeIcon, complaints: MessageSquareWarningIcon } as const;

const focus =
  "outline-none focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export function LandingPage({ lang }: { lang: LandingLang }) {
  const t = LANDING_COPY[lang];
  return (
    <div lang={t.htmlLang} className="min-h-svh bg-background text-foreground">
      <a
        href="#main"
        className={`sr-only rounded-md bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 ${focus}`}
      >
        {t.skipLink}
      </a>
      <header className="border-b">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="flex items-center gap-2 text-lg font-semibold">
            <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <DropletsIcon className="size-4" aria-hidden="true" />
            </span>
            {t.brandLabel}
          </p>
          <nav aria-label={t.languageNavLabel}>
            <ul className="flex gap-1">
              {t.languageLinks.map((l) => (
                <li key={l.lang}>
                  <Link
                    href={LANDING_PATH[l.lang]}
                    hrefLang={l.lang}
                    lang={l.lang}
                    aria-current={l.lang === lang ? "page" : undefined}
                    className={`inline-flex min-h-11 items-center rounded-md px-3 text-sm underline-offset-4 hover:underline aria-[current=page]:font-semibold aria-[current=page]:underline ${focus}`}
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="mx-auto max-w-4xl px-4 py-10 outline-none">
        <section aria-labelledby="hero-heading" className="flex flex-col items-start gap-4">
          <h1 id="hero-heading" className="text-balance text-3xl font-semibold sm:text-4xl">
            {t.heroHeading}
          </h1>
          <p className="max-w-prose text-lg text-muted-foreground">{t.heroText}</p>
          <a
            href="#portal"
            className={`inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-5 text-primary-foreground ${focus}`}
          >
            {t.heroCta}
            <ArrowRightIcon className="size-4" aria-hidden="true" />
          </a>
        </section>

        <section aria-labelledby="features-heading" className="mt-14">
          <h2 id="features-heading" className="text-2xl font-semibold">
            {t.featuresHeading}
          </h2>
          <ul className="mt-6 grid gap-4 sm:grid-cols-3">
            {t.features.map((f) => {
              const Icon = icons[f.id];
              return (
                <li key={f.id} className="rounded-xl border bg-card p-5 text-card-foreground">
                  <Icon className="size-6 text-primary" aria-hidden="true" />
                  <h3 className="mt-3 text-lg font-semibold">{f.heading}</h3>
                  <p className="mt-2 text-muted-foreground">{f.text}</p>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="steps-heading" className="mt-14">
          <h2 id="steps-heading" className="text-2xl font-semibold">
            {t.stepsHeading}
          </h2>
          <ol className="mt-4 list-decimal space-y-2 pl-6 marker:font-semibold">
            {t.steps.map((s) => (
              <li key={s} className="max-w-prose pl-1">
                {s}
              </li>
            ))}
          </ol>
        </section>

        <section
          id="portal"
          aria-labelledby="portal-heading"
          className="mt-14 scroll-mt-6 rounded-xl border bg-card p-6 text-card-foreground"
        >
          <h2 id="portal-heading" className="text-2xl font-semibold">
            {t.portalHeading}
          </h2>
          <p className="mt-2 text-muted-foreground">{t.portalText}</p>
          {/* A plain GET form: /welcome/portal validates the code and redirects to /portal/<code>. Works without JS. */}
          <form action="/welcome/portal" method="get" className="mt-4 flex max-w-md flex-col gap-3">
            <label htmlFor="orgCode" className="font-medium">
              {t.codeLabel}
            </label>
            <input
              id="orgCode"
              name="orgCode"
              type="text"
              required
              minLength={2}
              maxLength={32}
              pattern={ORG_CODE_PATTERN.source.slice(1, -1)}
              title={t.codeError}
              autoComplete="organization"
              autoCapitalize="characters"
              spellCheck={false}
              aria-describedby="orgCode-hint"
              className={`min-h-11 rounded-lg border border-input bg-background px-3 text-base ${focus}`}
            />
            <input type="hidden" name="lang" value={lang} />
            <p id="orgCode-hint" className="text-sm text-muted-foreground">
              {t.codeHint}
            </p>
            <button
              type="submit"
              className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-primary-foreground ${focus}`}
            >
              {t.codeSubmit}
              <ArrowRightIcon className="size-4" aria-hidden="true" />
            </button>
          </form>
        </section>
      </main>

      <footer className="mt-14 border-t">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-4 py-6 text-sm">
          <p className="text-muted-foreground">{t.footer}</p>
          <p>
            <span className="text-muted-foreground">{t.staffText} </span>
            <Link href="/sign-in" className={`rounded-sm underline underline-offset-4 ${focus}`}>
              {t.staffLink}
            </Link>
          </p>
        </div>
      </footer>
    </div>
  );
}
