import { Suspense } from "react";
import { Unavailable } from "@/components/portal/states";
import { ButtonLink, Card, EmptyState, PageTitle, SectionHeading, StatusPill } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang, load, portalPath, portalTimeZone } from "@/data/portal/session";
import { moment } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { READING_STATUS } from "@/lib/portal/view";

export const generateMetadata = () => portalTitle("readings.title");

export default function ReadingsPage({ params }: PageProps<"/portal/[orgCode]/readings">) {
  return (
    <Suspense fallback={<p role="status">…</p>}>
      <Readings params={params} />
    </Suspense>
  );
}

async function Readings({ params }: Pick<PageProps<"/portal/[orgCode]/readings">, "params">) {
  const { orgCode } = await params;
  const lang = await getLang();
  const meters = await load(orgCode, (api) => api.portal.readings.meters());
  if (!meters.ok) return <Unavailable lang={lang} title={t(lang, "readings.title")} />;
  const mine = await load(orgCode, (api) => api.portal.readings.list({ limit: 25 }));
  const timeZone = await portalTimeZone(orgCode);
  const rows = mine.ok ? mine.data : [];
  const accountOf = new Map(meters.data.map((m) => [m.accountId, m.accountNumber]));
  return (
    <>
      <PageTitle lead={t(lang, "readings.lead")}>{t(lang, "readings.title")}</PageTitle>
      {meters.data.length === 0 ? (
        <EmptyState>{t(lang, "readings.noMeters")}</EmptyState>
      ) : (
        <>
          <ul className="flex flex-col gap-3">
            {meters.data.map((m) => (
              <li key={m.meterId}>
                <Card aria-label={t(lang, "home.account", { number: m.accountNumber })}>
                  <h2 className="text-lg font-semibold">{t(lang, "home.account", { number: m.accountNumber })}</h2>
                  <p className="mt-1 text-base">
                    {t(lang, "readings.last")}:{" "}
                    {m.lastReading ? (
                      <>
                        <span className="tabular font-medium">{m.lastReading.value}</span>, {moment(m.lastReading.readAt, lang, timeZone)} ({t(lang, `readings.lastBy.${m.lastReading.by}`)})
                      </>
                    ) : (
                      t(lang, "readings.noLast")
                    )}
                  </p>
                  <div className="mt-3">
                    <ButtonLink variant="primary" href={`${portalPath(orgCode, "/readings/new")}?meter=${m.meterId}`}>
                      {t(lang, "readings.send")}
                    </ButtonLink>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
          <section className="mt-8" aria-labelledby="mine">
            <SectionHeading id="mine">{t(lang, "readings.mine")}</SectionHeading>
            {rows.length === 0 ? <EmptyState>{t(lang, "readings.empty")}</EmptyState> : null}
            <ul className="flex flex-col gap-3">
              {rows.map((r) => {
                const status = READING_STATUS[r.outcome.status];
                return (
                  <li key={r.id} className="rounded-xl border bg-card p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="tabular text-xl font-semibold">{r.value}</p>
                        <p className="text-sm text-muted-foreground">
                          {moment(r.recordedAt, lang, timeZone)} · {t(lang, "home.account", { number: accountOf.get(r.accountId) ?? "" })}
                        </p>
                      </div>
                      <StatusPill tone={status?.tone ?? "neutral"}>{status ? t(lang, status.key) : r.outcome.message}</StatusPill>
                    </div>
                    {r.outcome.reference ? <p className="mt-1 text-base">{t(lang, "readings.reference", { reference: r.outcome.reference })}</p> : null}
                    {r.outcome.reason ? <p className="mt-1 text-base">{t(lang, "readings.reason", { reason: r.outcome.reason })}</p> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      )}
    </>
  );
}
