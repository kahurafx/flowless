import { notFound } from "next/navigation";
import { connection } from "next/server";
import { accountLabels } from "./account-labels";
import { orNull } from "./accounts";
import { requireMetering } from "./metering";
import { listPeople } from "./people";
import { getApi } from "./session";
import { ageFilterOf, inAgeFilter } from "@/lib/portal-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The most cases whose bill status is looked up for the "billed" filter: the list has no such field, only the detail does. */
export const BILLED_LOOKUP_CAP = 50;

const frameOf = (session: Awaited<ReturnType<typeof requireMetering>>) => ({
  locale: session.organization.settings.locale,
  timeZone: session.organization.settings.timeZone,
  canResolve: session.access.permissions.some((p) => p === "readings:approve"),
  canPostCorrection: session.access.permissions.some((p) => p === "billing:run"),
  // Phase 10: a dispute case can be opened from a disagreement (Collections licensed, `collections:manage`).
  canOpenDispute: session.organization.entitlements.includes("collections") && session.access.permissions.some((p) => p === "collections:manage"),
});

/** M-03, M-11: the queue of customer readings that disagree with the meter reader's. Needs Metering and `readings:read`. */
export async function listDisagreements(params: { state?: string | undefined; priority?: string | undefined; age?: string | undefined; billed?: string | undefined }) {
  await connection();
  const session = await requireMetering("readings:read");
  const { api } = await getApi();
  const state = params.state === "resolved" || params.state === "all" ? params.state : "open";
  const priority = params.priority === "high" || params.priority === "normal" ? params.priority : undefined;
  const age = ageFilterOf(params.age);
  const billed = params.billed === "yes" || params.billed === "no" ? params.billed : undefined;
  const all = await api.metering.disagreements.list({ state, limit: 200 });
  let rows = all.filter((r) => (!priority || r.priority === priority) && inAgeFilter(r.ageDays, age));
  let billedChecked = 0;
  const billedOf = new Map<string, boolean>();
  if (billed) {
    const look = rows.slice(0, BILLED_LOOKUP_CAP);
    billedChecked = look.length;
    const details = await Promise.all(look.map((r) => orNull(api.metering.disagreements.get({ id: r.id }))));
    for (const d of details) if (d) billedOf.set(d.id, d.billing.billed);
    rows = look.filter((r) => billedOf.get(r.id) === (billed === "yes"));
  }
  const labels = await accountLabels(rows.flatMap((r) => (r.accountId ? [r.accountId] : [])));
  return {
    rows,
    state,
    truncatedLookup: Boolean(billed) && all.length > billedChecked,
    billedChecked,
    accountLabels: Object.fromEntries(labels),
    ...frameOf(session),
  };
}

/** One case: both readings with photos, GPS, reader and time, the live comparison, the bill's status and the steps taken. */
export async function getDisagreement(id: string) {
  await connection();
  const session = await requireMetering("readings:read");
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const c = await orNull(api.metering.disagreements.get({ id }));
  if (!c) notFound();
  const [labels, people] = await Promise.all([accountLabels(c.accountId ? [c.accountId] : []), listPeople()]);
  const label = c.accountId ? labels.get(c.accountId) : undefined;
  return {
    c,
    accountNumber: label?.number ?? null,
    customerName: label?.customerName ?? null,
    people,
    ...frameOf(session),
  };
}
export type DisagreementPage = Awaited<ReturnType<typeof getDisagreement>>;
