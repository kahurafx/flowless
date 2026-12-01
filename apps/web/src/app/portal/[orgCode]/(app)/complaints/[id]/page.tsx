import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, Card, FormAlert, PageTitle, SectionHeading, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalTimeZone } from "@/data/portal/session";
import { moment } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { COMPLAINT_STATUS, oneParam, uuidParam } from "@/lib/portal/view";
import { NoteForm } from "../complaint-forms";

export const generateMetadata = () => portalTitle("complaints.title");

export default function ComplaintPage({ params, searchParams }: PageProps<"/portal/[orgCode]/complaints/[id]">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Complaint params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Complaint({ params, searchParams }: Pick<PageProps<"/portal/[orgCode]/complaints/[id]">, "params" | "searchParams">) {
  const { orgCode, id } = await params;
  const query = await searchParams;
  const lang = await getLang();
  if (!uuidParam(id)) notFound();
  const result = await load(orgCode, (api) => api.portal.complaints.get({ id }));
  if (!result.ok) {
    if (result.kind === "not_found") notFound();
    return <Unavailable lang={lang} title={t(lang, "complaints.title")} />;
  }
  const timeZone = await portalTimeZone(orgCode);
  const c = result.data;
  const status = COMPLAINT_STATUS[c.status];
  return (
    <>
      <PageTitle>
        {t(lang, "complaints.reference")} {c.reference}
      </PageTitle>
      {oneParam(query.sent) ? (
        <div className="mb-4">
          <FormAlert tone="success">{t(lang, "complaints.sent", { reference: c.reference })}</FormAlert>
        </div>
      ) : null}
      <Card aria-label={t(lang, "complaints.reference")}>
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : c.statusText}</StatusPill>
          <span className="text-sm text-muted-foreground">{t(lang, "complaints.sentOn", { date: moment(c.createdAt, lang, timeZone) })}</span>
        </div>
      </Card>
      <section className="mt-6" aria-labelledby="timeline">
        <SectionHeading id="timeline">{t(lang, "complaints.timeline")}</SectionHeading>
        <ol className="flex flex-col gap-3">
          {c.timeline.map((event, index) => (
            <li key={`${String(event.at)}-${index}`} className="rounded-xl border bg-card p-4">
              <p className="text-sm text-muted-foreground">
                <span className="font-medium text-foreground">{event.by === "you" ? t(lang, "app.you") : t(lang, "app.utility")}</span> · {moment(event.at, lang, timeZone)}
              </p>
              <p className="mt-1 whitespace-pre-line text-base">{event.body}</p>
              {event.fileIds.length > 0 ? <p className="mt-1 text-sm text-muted-foreground">{t(lang, "complaints.photos.count", { count: event.fileIds.length })}</p> : null}
            </li>
          ))}
        </ol>
      </section>
      <section className="mt-8" aria-labelledby="reply">
        <SectionHeading id="reply">{t(lang, "complaints.addNote")}</SectionHeading>
        {c.status === "closed" ? (
          <div className="flex flex-col gap-3">
            <FormAlert tone="info">{t(lang, "complaints.closed")}</FormAlert>
            <p>
              <ButtonLink href={portalPath(orgCode, "/complaints/new")}>{t(lang, "complaints.new")}</ButtonLink>
            </p>
          </div>
        ) : (
          <NoteForm orgCode={orgCode} lang={lang} complaintId={c.id} resolved={c.status === "resolved"} />
        )}
      </section>
    </>
  );
}
