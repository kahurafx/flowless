import { TEMPLATE_LANGUAGES } from "@flowless/shared-types";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getTemplates } from "@/data/communications";
import { SeedDefaultsButton, TemplateCard, type TemplateView } from "./template-editor";

export const metadata = { title: "Message templates" };

// N-07: the wording of each notice, per language, with versions. A save is a new version; nothing is overwritten.
export default function TemplatesPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Templates />
    </Suspense>
  );
}

async function Templates() {
  const d = await getTemplates();
  const views: TemplateView[] = d.catalog.flatMap((entry) =>
    TEMPLATE_LANGUAGES.map((language) => {
      const saved = d.saved.find((t) => t.key === entry.key && t.language === language && t.channel === "sms");
      return {
        key: entry.key,
        label: entry.label,
        language,
        channel: "sms",
        placeholders: Object.keys(entry.placeholders),
        templateId: saved?.id ?? null,
        version: saved?.version ?? 0,
        body: saved?.body ?? entry.defaults[language],
        active: saved?.active ?? true,
        saved: !!saved,
      };
    }),
  );
  const catalogKeys = new Set(d.catalog.map((c) => c.key));
  const others: TemplateView[] = d.saved
    .filter((t) => !catalogKeys.has(t.key))
    .map((t) => ({ key: t.key, label: t.key, language: t.language, channel: t.channel, placeholders: [], templateId: t.id, version: t.version, body: t.body, active: t.active, saved: true }));
  const missing = views.filter((v) => !v.saved).length;
  return (
    <>
      <PageHeader
        title="Message templates"
        description="The wording of the notices the platform sends. Write fields as {{name}}; a field that is not available for the notice is refused when you save. Customers get their language's template, or English when theirs is missing."
        actions={d.can.configure && missing > 0 && <SeedDefaultsButton missing={missing} />}
      />
      <div className="grid max-w-4xl gap-4">
        {[...views, ...others].map((v) => (
          <TemplateCard key={`${v.key}:${v.language}:${v.channel}`} view={v} canEdit={d.can.configure} locale={d.locale} timeZone={d.timeZone} />
        ))}
      </div>
    </>
  );
}
