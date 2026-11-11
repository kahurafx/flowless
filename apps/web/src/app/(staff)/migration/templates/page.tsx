import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { DownloadButton } from "@/components/migration/download-button";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { listImportTemplates } from "@/data/migration";
import { TIER_LABELS } from "@/lib/migration-view";
import { templateAction } from "../actions";

export const metadata = { title: "Import templates" };

// Q-01: one CSV template per entity, in the order they commit. Entities of unlicensed modules are not offered.
export default function TemplatesPage() {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/migration" />}>
        <ArrowLeftIcon />
        Data import
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Templates />
      </Suspense>
    </>
  );
}

async function Templates() {
  const { templates } = await listImportTemplates();
  return (
    <>
      <PageHeader
        title="Import templates"
        description="Prepare the legacy export to these columns, or upload your own headers and map them on the batch. The first column is always legacy_id, the record's id in the legacy system. Money is in major units with at most two decimals; dates are the original dates. Tables commit in this order."
      />
      <div className="grid gap-3">
        {templates.map((t) => (
          <details key={t.entity} className="rounded-xl border bg-card">
            <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
              <span className="font-medium">{t.label}</span>
              <span className="text-muted-foreground">{t.tier === "A" ? "Any tier" : "Tier B and C"}</span>
            </summary>
            <div className="grid gap-3 border-t p-4">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1 pr-4 font-medium">Column</th>
                      <th className="py-1 pr-4 font-medium">Required</th>
                      <th className="py-1 pr-4 font-medium">Example</th>
                      <th className="py-1 font-medium">Meaning</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.columns.map((c) => (
                      <tr key={c.key} className="border-t align-top">
                        <td className="py-1 pr-4 font-mono text-xs">{c.key}</td>
                        <td className="py-1 pr-4">{c.required ? "Yes" : "No"}</td>
                        <td className="py-1 pr-4 font-mono text-xs">{c.example ?? ""}</td>
                        <td className="py-1 text-muted-foreground">{c.description ?? c.label}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <DownloadButton label={`Download ${t.entity}-template.csv`} load={templateAction.bind(null, t.entity)} />
              </div>
            </div>
          </details>
        ))}
      </div>
      <p className="mt-4 text-xs text-muted-foreground">{TIER_LABELS.A}. {TIER_LABELS.B}. {TIER_LABELS.C}.</p>
    </>
  );
}
