import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, EmptyState, PageTitle, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalTimeZone } from "@/data/portal/session";
import { moment } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { COMPLAINT_STATUS } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("complaints.title");

export default function ComplaintsPage({ params }: PageProps<"/portal/[orgCode]/complaints">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Complaints params={params} />
    </Suspense>
  );
}

async function Complaints({ params }: Pick<PageProps<"/portal/[orgCode]/complaints">, "params">) {
  const { orgCode } = await params;
  const lang = await getLang();
  const [list, categories] = await Promise.all([load(orgCode, (api) => api.portal.complaints.list({ limit: 50 })), load(orgCode, (api) => api.portal.complaints.categories())]);
  if (!list.ok) return <Unavailable lang={lang} title={t(lang, "complaints.title")} />;
  const timeZone = await portalTimeZone(orgCode);
  const label = new Map((categories.ok ? categories.data : []).map((c) => [c.key, c.label]));
  return (
    <>
      <PageTitle lead={t(lang, "complaints.lead")}>{t(lang, "complaints.title")}</PageTitle>
      <p className="mb-4">
        <ButtonLink variant="primary" href={portalPath(orgCode, "/complaints/new")}>
          {t(lang, "complaints.new")}
        </ButtonLink>
      </p>
      {list.data.length === 0 ? <EmptyState>{t(lang, "complaints.empty")}</EmptyState> : null}
      <ul className="flex flex-col gap-3">
        {list.data.map((c) => {
          const status = COMPLAINT_STATUS[c.status];
          return (
            <li key={c.id} className="rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h2 className="text-lg font-semibold">
                  <a className="inline-flex min-h-11 items-center underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring" href={portalPath(orgCode, `/complaints/${c.id}`)}>
                    {label.get(c.category) ?? c.category}
                  </a>
                </h2>
                <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : c.statusText}</StatusPill>
              </div>
              <p className="text-sm text-muted-foreground">
                {t(lang, "complaints.reference")} {c.reference} · {moment(c.createdAt, lang, timeZone)}
              </p>
            </li>
          );
        })}
      </ul>
    </>
  );
}
