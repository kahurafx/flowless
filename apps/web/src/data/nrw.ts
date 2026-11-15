import { notFound } from "next/navigation";
import { connection } from "next/server";
import { NRW_BALANCE_STATUSES } from "@flowless/shared-types";
import { getHierarchy } from "./hierarchy";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule, type Session } from "./session";

/*
 * Non-revenue water screens (R-01, R-02). Every function needs NRW licensed and `nrw:read`; computing needs `nrw:run`, which the
 * button checks and the procedure enforces. A limited member (K-03) is given only the DMAs their scope covers by the procedures.
 * DMAs come from the kernel hierarchy, so a DMA with no balance yet can be listed as "not computed".
 */

const NRW_EXCEPTION_TYPES = ["NRW_BULK_READING_MISSING", "NRW_NEGATIVE_BALANCE", "NRW_NO_BULK_METER", "NRW_LOW_COVERAGE", "NRW_NEGATIVE_REAL_LOSS"] as const;

export const requireNrw = () => requireModule("nrw", "nrw:read");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const holds = (s: Session, p: string) => s.access.permissions.some((x) => x === p);

function frame(session: Session) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    canRun: holds(session, "nrw:run"),
    canReport: holds(session, "reports:read"),
    now: new Date(),
  };
}

/** A window as one URL value, `2025-02-01_2025-02-28`. */
export const windowParam = (from: string, to: string) => `${from}_${to}`;
const parseWindow = (v: string | undefined) => {
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(v ?? "");
  return m ? { from: m[1]!, to: m[2]! } : null;
};

/** The latest balance of each DMA, with the DMAs that have none yet; filtered by status and by an exact window. */
export async function getNrwOverview(params: { status?: string | undefined; window?: string | undefined }) {
  await connection();
  const session = await requireNrw();
  const { api } = await getApi();
  const status = NRW_BALANCE_STATUSES.find((s) => s === params.status);
  const window = parseWindow(params.window);
  const [all, balances, hierarchy] = await Promise.all([
    api.nrw.balance.list({}),
    status || window ? api.nrw.balance.list({ ...(status ? { status } : {}), ...(window ? window : {}) }) : null,
    getHierarchy(),
  ]);
  const shown = balances ?? all;
  // The windows on offer are the ones the latest balances were computed for.
  const windows = [...new Map(all.map((b) => [windowParam(b.windowFrom, b.windowTo), { from: b.windowFrom, to: b.windowTo }])).entries()]
    .map(([value, w]) => ({ value, ...w }))
    .sort((a, b) => b.to.localeCompare(a.to));
  // DMAs the member may see that have no balance yet (only when nothing is filtered, or the list would be wrong).
  const scope = session.access.scope;
  const have = new Set(all.map((b) => b.dmaId));
  const notComputed =
    status || window
      ? []
      : hierarchy.areas
          .filter((a) => a.level === "dma" && a.archivedAt === null && !have.has(a.id) && (scope.kind === "all" || scope.areaIds.includes(a.id)))
          .map((a) => ({ id: a.id, name: a.name, code: a.code }))
          .sort((a, b) => a.name.localeCompare(b.name));
  return { rows: shown, windows, notComputed, status: status ?? null, window: window ? windowParam(window.from, window.to) : null, ...frame(session) };
}

/** One DMA: its latest balance in full, the history for the trend, and the open NRW exceptions placed on it. */
export async function getDmaPage(dmaId: string) {
  await connection();
  const session = await requireNrw();
  if (!UUID.test(dmaId)) notFound();
  const { api } = await getApi();
  const hierarchy = await getHierarchy();
  const area = hierarchy.areas.find((a) => a.id === dmaId);
  const scope = session.access.scope;
  if (!area || area.level !== "dma" || (scope.kind === "limited" && !scope.areaIds.includes(dmaId))) notFound();
  // The same "latest" as the overview and the report: newest window, then newest computation (not the history's first row).
  const [history, [newest]] = await Promise.all([api.nrw.balance.history({ dmaId, limit: 24 }), api.nrw.balance.list({ dmaId })]);
  const latest = newest ? await api.nrw.balance.get({ id: newest.id }) : null;
  // The queue needs `exceptions:read`, which a member with only `nrw:read` may not hold.
  const exceptionsReadable = holds(session, "exceptions:read");
  // One read per NRW type: the queue's single list is capped (oldest first), so a backlog of other exceptions could hide these.
  const [byType, people] = await Promise.all([
    exceptionsReadable ? Promise.all(NRW_EXCEPTION_TYPES.map((type) => api.exceptions.list({ view: "active", type, limit: 500 }))) : Promise.resolve(null),
    exceptionsReadable ? listPeople() : Promise.resolve([]),
  ]);
  const exceptions = byType ? byType.flat().sort((a, b) => a.raisedAt.getTime() - b.raisedAt.getTime()) : null;
  return {
    dma: { id: area.id, name: area.name, code: area.code, archived: area.archivedAt !== null },
    latest,
    history,
    exceptions: exceptions
      ? exceptions
          .filter((e) => e.areaId === dmaId && e.type.startsWith("NRW_"))
          .map((e) => ({ id: e.id, type: e.type, title: e.title, detail: e.detail, raisedAt: e.raisedAt, status: e.status, owner: e.ownerUserId ? (nameOf(people, e.ownerUserId) ?? "A colleague") : null }))
      : null,
    ...frame(session),
  };
}
export type DmaPage = Awaited<ReturnType<typeof getDmaPage>>;
