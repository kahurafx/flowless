"use client";

import { Button } from "@/components/portal/ui";
import { t } from "@/lib/portal/i18n";

// Bilingual on purpose, and it never shows the error's message (no customer data or internals on screen).
export default function PortalError({ unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
  return (
    <main id="main" tabIndex={-1} role="alert" className="mx-auto w-full max-w-md flex-1 px-4 py-8 outline-none">
      <h1 className="text-2xl font-semibold">{t("en", "app.error.title")}</h1>
      <p className="mt-2 text-base text-muted-foreground">{t("en", "app.error.body")}</p>
      <p lang="sw" className="mt-4 text-base text-muted-foreground">
        {t("sw", "app.error.body")}
      </p>
      <div className="mt-4">
        <Button type="button" onClick={() => unstable_retry()}>
          {t("en", "app.error.retry")} / {t("sw", "app.error.retry")}
        </Button>
      </div>
    </main>
  );
}
