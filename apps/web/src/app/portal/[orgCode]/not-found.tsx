import { t } from "@/lib/portal/i18n";

// Bilingual on purpose: this boundary cannot read the language cookie without suspending.
export default function PortalNotFound() {
  return (
    <main id="main" tabIndex={-1} className="mx-auto w-full max-w-md flex-1 px-4 py-8 outline-none">
      <h1 className="text-2xl font-semibold">{t("en", "app.notFound.title")}</h1>
      <p className="mt-2 text-base text-muted-foreground">{t("en", "app.notFound.body")}</p>
      <h2 lang="sw" className="mt-6 text-xl font-semibold">
        {t("sw", "app.notFound.title")}
      </h2>
      <p lang="sw" className="mt-2 text-base text-muted-foreground">
        {t("sw", "app.notFound.body")}
      </p>
    </main>
  );
}
