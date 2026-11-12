import { notFound } from "next/navigation";
import { connection } from "next/server";
import { accountLabels, type AccountLabel } from "./account-labels";
import { orNull } from "./accounts";
import { listPeople, nameOf, type Person } from "./people";
import { getApi, requireModule, type Session } from "./session";
import { stageActionOf, taskStatusOf, taskViewOf, type TaskView } from "@/lib/collection-tasks-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** Collections licensed and `collections:read`, else not found. Acting needs `:manage` (and `accounts:change_status` to record by hand), which the buttons check and the procedures enforce. */
export const requireCollections = () => requireModule("collections", "collections:read");

const holds = (session: Session, p: string) => session.access.permissions.some((x) => x === p);

/** What every Collections screen needs beside its data: formats, what the member may do, which optional modules are licensed. */
export function collectionsFrame(session: Session) {
  const licensed = session.organization.entitlements;
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    currency: session.organization.settings.currency,
    userId: session.user.id,
    can: { manage: holds(session, "collections:manage"), changeStatus: holds(session, "accounts:change_status"), settings: holds(session, "settings:manage") },
    licensed: { workOrders: licensed.includes("work-orders"), communications: licensed.includes("communications") },
  };
}
export type CollectionsFrame = ReturnType<typeof collectionsFrame>;

export const PAGE_SIZE = 50;

/** Collector tasks for one of four views (open, mine, worklist, closed), filtered by action and assignee. `tasks.list` has no count, so one extra row says whether there is a next page. */
export async function listCollectionTasks(params: { view?: string | undefined; action?: string | undefined; status?: string | undefined; assignee?: string | undefined; page?: number | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const view: TaskView = taskViewOf(params.view);
  const action = view === "worklist" ? "collector_task" : stageActionOf(params.action);
  const page = params.page ?? 0;
  const assignee = view === "mine" ? session.user.id : params.assignee && isUuid(params.assignee) ? params.assignee : undefined;
  const status = view === "closed" ? taskStatusOf(params.status) : undefined;
  const rows = await api.collections.tasks.list({
    limit: PAGE_SIZE + 1,
    offset: page * PAGE_SIZE,
    ...(view === "closed" ? (status === "done" || status === "cancelled" ? { status } : {}) : { open: true }),
    ...(action ? { action } : {}),
    ...(assignee ? { assigneeUserId: assignee } : {}),
    ...(params.assignee === "none" && view !== "mine" ? { unassigned: true } : {}),
  });
  // A closed view without a chosen status shows both closed states, which the API filters one status at a time.
  const wanted = view === "closed" && !status ? rows.filter((r) => r.status === "done" || r.status === "cancelled") : rows;
  const people = await listPeople();
  return { view, tasks: wanted.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE, page, people, ...collectionsFrame(session) };
}

/** One task with its event log and the people it can be assigned to. */
export async function getCollectionTask(id: string) {
  await connection();
  const session = await requireCollections();
  if (!isUuid(id)) notFound();
  const { api } = await getApi();
  const task = await orNull(api.collections.tasks.get({ id }));
  if (!task) notFound();
  const people = await listPeople();
  return { task, people, ...collectionsFrame(session) };
}
export type CollectionTaskPage = Awaited<ReturnType<typeof getCollectionTask>>;

/** The evaluation runs, newest first (D-01). */
export async function listCollectionRuns() {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const [runs, people] = await Promise.all([api.collections.runs.list({ limit: 30 }), listPeople()]);
  return { runs, people, ...collectionsFrame(session) };
}

/** Names for the accounts of a list of rows (one `accounts.get` each, empty without Accounts scope). */
export const labelsFor = (ids: readonly string[]): Promise<Map<string, AccountLabel>> => accountLabels(ids);
export const personName = (people: readonly Person[], id: string | null) => (id ? (nameOf(people, id) ?? "A colleague") : null);
