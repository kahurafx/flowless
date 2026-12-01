import { isEmailIdentifier, normalizeOrganizationCode, ORGANIZATION_CODE_HEADER, personalBranch, qualifiedUsername, workLevel } from "@flowless/shared-types";
import { TRPCClientError } from "@trpc/client";
import { useNetworkState as useDeviceNetwork } from "expo-network";
import type { SQLiteDatabase } from "expo-sqlite";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "../components/ui";
import { api, authClient } from "../lib/api";
import { haptic, type HapticCue } from "../lib/haptics";
import { coalesce, EMPTY_INBOX, inboxView, markSeen, NOTICE_LIMIT, refreshInbox, unreadIds, type Notice, type PendingRead } from "../lib/notifications";
import { abilitiesOf, type Abilities } from "../lib/permissions";
import { readPhotoRule, type ReadingRule } from "../lib/photo-rule";
import { jobMeterTargets, readJobMeters, type CachedJobMeter } from "../lib/job-meters";
import { assembleTasks, inChunks, latestPerRoute, mergeTasks, type PastReading, type Round, type RoundTask } from "../lib/readings";
import { fromPreview, type ReviewBranch } from "../lib/review";
import { loadMeta, loadRows, openUserDb, saveChanges, stringifyMeta, type CollectionChange } from "../lib/storage/db";
import { clearLastUser, readLastUser, writeLastUser, writeOrgCode } from "../lib/storage/last-user";
import type { SyncItem, Transport } from "../lib/sync/ops";
import { pruneQueue } from "../lib/sync/prune";
import { shouldSendAfterCapture } from "../lib/sync/auto";
import { clearYesterday, pruneTombstones, removedIds, settleOrders, settleTasks, type DoneVisit, type LastReading, type Tombstone } from "../lib/settle";
import { isUnsent, runQueue, syncMessage, type ItemUpdate } from "../lib/sync/queue";
import { trpcTransport } from "../lib/sync/transport";
import { useTheme } from "../lib/theme";
import type { AppNode, Area, ConditionLog, Connection, Dma, Pipe, Structure, Subnetwork, ValveLog, WorkKind, WorkOrder } from "../lib/types";
import { FieldContext, useFieldValue } from "./field";
import { JobsContext, useJobsState } from "./jobs";
import { NetworkContext, useNetworkState } from "./network";
import { NotificationsContext, useInboxState, type NotificationsValue } from "./notifications";
import { ReadingsContext, useReadingsState } from "./readings";
import { ReviewContext, useReviewState, type ReviewValue } from "./review";
import { SessionContext, SIGNED_OUT, useSessionState, type SessionMeta, type SessionValue, type SignInResult } from "./session";
import { SyncContext, useSyncState, type SyncValue } from "./sync";
import { ToastContext } from "./toast";
import { useActions } from "./use-actions";

/**
 * The app's state, split by area: `useSession()`, `useNetwork()`, `useJobs()`, `useField()`,
 * `useReview()`, `useSync()`, `useNotifications()`. This file wires them together and owns what crosses areas: keeping
 * everything on disk, reading the server (`pull`), signing in and out, and the sync run.
 *
 * Field work is local-first: an action changes what this phone shows at once and queues the exact
 * API call(s) it stands for (`Op`, lib/sync/ops.ts). "Sync now" sends the queue in order through a
 * `Transport`, then reads everything again, which replaces the phone's guesses with the server's
 * answer. What the server says back to each op (applied, stale, rejected with a reason) lands on the
 * queue item, which is what the Sync screen shows. The lists are only re-read with nothing left to
 * send, so unsent work never disappears from the screen.
 *
 * All of it is also on disk (lib/storage/db.ts). React state stays what screens read; a layout
 * effect commits each state change to SQLite before it reaches the screen, so an action and its
 * queued op are saved together, and a restart with no connection opens where it left off.
 */

const BOOT_TIMEOUT_MS = 8000;
/** How long finished items stay on the Sync screen. Anything unsent stays until it's dealt with. */
const FIELD_READING_KINDS: ReadonlySet<SyncItem["kind"]> = new Set(["reading", "attempt", "meter"]);
const MAX_OVERLAY_BRANCHES = 8;

/** The server said this session is over. Anything else (no signal, a timeout) isn't a reason to stop working. */
class SessionEnded extends Error {}
const isSessionEnded = (err: unknown) => err instanceof SessionEnded || (err instanceof TRPCClientError && (err.data as { code?: string } | undefined)?.code === "UNAUTHORIZED");

const byId = (row: { id: string }) => row.id;
const sortByDue = (orders: WorkOrder[]) => [...orders].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());

type Lists = {
  nodes: AppNode[];
  pipes: Pipe[];
  structures: Structure[];
  connections: Connection[];
  dmas: Dma[];
  subnetworks: Subnetwork[];
  conditionLogs: ConditionLog[];
  valveLogs: ValveLog[];
  areas: Area[];
  kinds: WorkKind[];
  workOrders: WorkOrder[];
  /** The meters of open reading jobs (M-12), by job. */
  jobMeters: CachedJobMeter[];
  branches: ReviewBranch[];
  rounds: Round[];
  readingTasks: RoundTask[];
  /** The reading photo rule (M-04), as last pulled. */
  readingRules: ReadingRule[];
  /** Cleared tasks and orders, so a stale pull cannot bring them back (P1b). */
  tombstones: Tombstone[];
  /** One last valid reading per meter. */
  lastReadings: LastReading[];
  /** Today's finished visits, display only. */
  doneToday: DoneVisit[];
  /** The newest in-app notices (K-07), and the ones read here that the server doesn't know about yet. */
  notices: Notice[];
  noticeReads: PendingRead[];
  queue: SyncItem[];
};

/** What's kept on disk besides the lists. */
type SavedMeta = { session: SessionMeta; savedOrgCode: string; lastSyncedAt: Date | null };

const keyOf: { [K in keyof Lists]: (row: Lists[K][number]) => string } = {
  nodes: byId,
  pipes: byId,
  structures: byId,
  connections: byId,
  dmas: byId,
  subnetworks: byId,
  conditionLogs: byId,
  valveLogs: byId,
  areas: byId,
  workOrders: byId,
  jobMeters: byId,
  queue: byId,
  kinds: (k) => k.key,
  branches: (b) => b.branch,
  rounds: byId,
  readingTasks: byId,
  readingRules: byId,
  tombstones: byId,
  lastReadings: (r) => r.meterId,
  doneToday: byId,
  notices: byId,
  noticeReads: byId,
};

/** A branch's own versions replace main's by id. */
function overlay<T extends { id: string }>(base: T[], onBranch: T[]): T[] {
  if (onBranch.length === 0) return base;
  const mine = new Map(onBranch.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const merged = base.map((r) => {
    seen.add(r.id);
    return mine.get(r.id) ?? r;
  });
  return [...merged, ...onBranch.filter((r) => !seen.has(r.id))];
}

export function AppProvider({ children, transport = trpcTransport }: { children: ReactNode; transport?: Transport }) {
  const insets = useSafeAreaInsets();
  const { c } = useTheme();

  /* ---------- toast ---------- */

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((message: string, cue?: HapticCue) => {
    if (cue) haptic[cue]();
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }, []);

  /* ---------- the areas ---------- */

  const session = useSessionState();
  const network = useNetworkState();
  const review = useReviewState();
  const sync = useSyncState(showToast);
  const userId = session.meta.user.id;

  const jobs = useJobsState({
    userId,
    abilities: session.abilities,
    nodes: network.value.nodes,
    enqueue: sync.enqueue,
    onReviewed: (code, approved) =>
      // Approving closes the job; the engineer posts the data separately.
      review.setBranches((bs) => bs.map((b) => (b.origin?.ref === code ? { ...b, origin: { ...b.origin, status: approved ? "completed" : "in_progress" } } : b))),
  });

  const readings = useReadingsState({ enqueue: sync.enqueue });
  const inbox = useInboxState();

  const field = useFieldValue({
    userId,
    abilities: session.abilities,
    kinds: jobs.kinds,
    network: network.value,
    setNodes: network.setNodes,
    setPipes: network.setPipes,
    setStructures: network.setStructures,
    setConnections: network.setConnections,
    setConditionLogs: network.setConditionLogs,
    setValveLogs: network.setValveLogs,
    jobs: jobs.links,
    enqueue: sync.enqueue,
  });

  /* ---------- on disk ---------- */

  const dbRef = useRef<SQLiteDatabase | null>(null);
  const savedLists = useRef<Lists | null>(null);
  const savedMeta = useRef<string | null>(null);
  const current: Lists = {
    nodes: network.value.nodes,
    pipes: network.value.pipes,
    structures: network.value.structures,
    connections: network.value.connections,
    dmas: network.value.dmas,
    subnetworks: network.value.subnetworks,
    conditionLogs: network.value.conditionLogs,
    valveLogs: network.value.valveLogs,
    areas: network.value.areas,
    kinds: jobs.kinds,
    workOrders: jobs.workOrders,
    jobMeters: jobs.jobMeters,
    branches: review.branches,
    rounds: readings.value.rounds,
    readingTasks: readings.value.tasks,
    readingRules: readings.rules,
    tombstones: readings.removed,
    lastReadings: readings.lastReadings,
    doneToday: readings.doneToday,
    notices: inbox.inbox.notices,
    noticeReads: inbox.inbox.reads,
    queue: sync.queue,
  };

  // Before paint, so nothing on screen says "saved" until it is. React batches an action's state
  // changes into one render, which makes the record and its queued op one transaction.
  useLayoutEffect(() => {
    const db = dbRef.current;
    const before = savedLists.current;
    if (!db || !before) return;
    const meta = stringifyMeta({ session: session.meta, savedOrgCode: session.savedOrgCode, lastSyncedAt: sync.lastSyncedAt } satisfies SavedMeta);
    const changes = (Object.keys(current) as (keyof Lists)[])
      .filter((name) => current[name] !== before[name])
      .map((name) => ({ collection: name, previous: before[name], next: current[name], keyOf: keyOf[name] }) as unknown as CollectionChange);
    try {
      saveChanges(db, changes, { previous: savedMeta.current, next: meta });
      savedLists.current = current;
      savedMeta.current = meta;
    } catch (err) {
      console.error("Couldn't save to this phone", err);
      // Not in this effect's body: a toast is a state change, and this effect runs after every render.
      setTimeout(() => showToast("Couldn't save to this phone. Check it has free storage."), 0);
    }
  });

  /** Open this person's data and put it on screen. Returns what's in it, since state won't have updated yet. */
  const openStore = (id: string) => {
    dbRef.current = null;
    const db = openUserDb(id);
    const lists: Lists = {
      nodes: loadRows<AppNode>(db, "nodes"),
      pipes: loadRows<Pipe>(db, "pipes"),
      structures: loadRows<Structure>(db, "structures"),
      connections: loadRows<Connection>(db, "connections"),
      dmas: loadRows<Dma>(db, "dmas"),
      subnetworks: loadRows<Subnetwork>(db, "subnetworks"),
      conditionLogs: loadRows<ConditionLog>(db, "conditionLogs").sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime()),
      valveLogs: loadRows<ValveLog>(db, "valveLogs").sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime()),
      areas: loadRows<Area>(db, "areas"),
      kinds: loadRows<WorkKind>(db, "kinds"),
      workOrders: sortByDue(loadRows<WorkOrder>(db, "workOrders")),
      jobMeters: loadRows<CachedJobMeter>(db, "jobMeters"),
      branches: loadRows<ReviewBranch>(db, "branches"),
      rounds: loadRows<Round>(db, "rounds"),
      readingTasks: loadRows<RoundTask>(db, "readingTasks"),
      readingRules: loadRows<ReadingRule>(db, "readingRules"),
      tombstones: loadRows<Tombstone>(db, "tombstones"),
      lastReadings: loadRows<LastReading>(db, "lastReadings"),
      doneToday: loadRows<DoneVisit>(db, "doneToday"),
      notices: loadRows<Notice>(db, "notices"),
      noticeReads: loadRows<PendingRead>(db, "noticeReads"),
      // Newest first on screen; saved in the order they were made. Old finished items age out.
      queue: pruneQueue(loadRows<SyncItem>(db, "queue").reverse(), Date.now()),
    };
    const meta = loadMeta<SavedMeta>(db);
    network.setNodes(lists.nodes);
    network.setPipes(lists.pipes);
    network.setStructures(lists.structures);
    network.setConnections(lists.connections);
    network.setDmas(lists.dmas);
    network.setSubnetworks(lists.subnetworks);
    network.setConditionLogs(lists.conditionLogs);
    network.setValveLogs(lists.valveLogs);
    network.setAreas(lists.areas);
    jobs.setKinds(lists.kinds);
    jobs.setWorkOrders(lists.workOrders);
    jobs.setJobMeters(lists.jobMeters);
    review.setBranches(lists.branches);
    readings.setRounds(lists.rounds);
    readings.setRules(lists.readingRules);
    // Confirmed work clears off the phone as soon as it is opened (before the queue is pruned of it).
    const when = new Date();
    const cleared = settleTasks({ tasks: lists.readingTasks, removed: lists.tombstones, lastReadings: lists.lastReadings, done: clearYesterday(lists.doneToday, when) }, lists.queue, when);
    const orders = settleOrders(lists.workOrders, cleared.removed, lists.queue, when);
    readings.setTasks(cleared.tasks);
    readings.setRemoved(orders.removed);
    readings.setLastReadings(cleared.lastReadings);
    readings.setDoneToday(cleared.done);
    jobs.setWorkOrders(orders.orders);
    sync.setQueue(lists.queue);
    inbox.write(() => ({ notices: lists.notices, reads: lists.noticeReads }));
    if (meta) {
      session.setMeta(meta.session);
      session.setSavedOrgCode(meta.savedOrgCode);
      sync.setLastSyncedAt(meta.lastSyncedAt);
    }
    savedLists.current = lists;
    savedMeta.current = meta ? stringifyMeta(meta) : null;
    dbRef.current = db;
    return { lists, meta };
  };

  /* ---------- connection ---------- */

  const device = useDeviceNetwork();
  const deviceOnline = device.isConnected !== false && device.isInternetReachable !== false;
  const online = deviceOnline && !sync.workOffline;

  const onlineRef = useRef(online);
  useLayoutEffect(() => {
    onlineRef.current = online;
  }, [online]);

  /* ---------- notifications ---------- */

  /** The organization the server session is for; empty until that is known. */
  const inboxOrg = useRef("");
  const inboxRun = useRef<(() => Promise<void>) | null>(null);
  const { read: readInbox, write: writeInbox } = inbox;
  /**
   * Send the waiting reads and read the list again (K-07). Apart from the field sync on purpose: it
   * runs whatever the queue's state, nothing waits for it, and a failure only warns.
   */
  const refreshNotices = useCallback(() => {
    inboxRun.current ??= coalesce(async () => {
      const db = dbRef.current;
      const orgId = inboxOrg.current;
      if (!db || !orgId || !onlineRef.current) return;
      await refreshInbox(
        {
          list: () => api.notifications.list.query({ limit: NOTICE_LIMIT }),
          markRead: (ids) => api.notifications.markRead.mutate({ ids }),
        },
        { orgId, read: readInbox, write: writeInbox, stale: () => dbRef.current !== db || inboxOrg.current !== orgId },
      );
    });
    return inboxRun.current().catch((err: unknown) => console.warn("Couldn't refresh notifications", err));
  }, [readInbox, writeInbox]);

  /* ---------- reading the server ---------- */

  /** Read everything this person can see. Throws if the server can't be reached. */
  const pull = async (me: SessionMeta, abilities: Abilities) => {
    const gis = me.modules.includes("gis") && me.permissions.includes("gis:read");
    const jobsOn = abilities.seeJobs;
    const open = ["pending", "in_progress", "blocked", "submitted"] as const;

    const [n, p, conn, st, d, sn, cond, valves, areaList, openJobs, recentJobs, jobKinds, rows] = await Promise.all([
      gis ? api.gis.nodes.list.query() : [],
      gis ? api.gis.pipes.list.query() : [],
      gis ? api.gis.connections.list.query() : [],
      gis ? api.gis.structures.list.query() : [],
      gis ? api.gis.dmas.list.query() : [],
      gis ? api.gis.subnetworks.list.query() : [],
      gis ? api.gis.logs.conditionFeed.query({ limit: 200 }) : [],
      gis ? api.gis.logs.valveFeed.query({ limit: 200 }) : [],
      api.hierarchy.areas.query({}),
      jobsOn ? api.workOrders.list.query({ statuses: [...open], limit: 200 }) : [],
      // What I finished lately stays on my list for a while (W-01).
      jobsOn ? api.workOrders.mine.query() : [],
      jobsOn ? api.workOrders.kinds.query() : [],
      gis && abilities.post ? api.gis.reconcile.branches.query() : [],
    ]);

    const gone = removedIds(readings.removedRef.current, "order");
    const orders = sortByDue([...new Map([...recentJobs, ...openJobs].map((o) => [o.id, o])).values()]).filter((o) => !gone.has(o.id));

    // Proposals on the branches this person works on (their jobs', their own) sit over the live network.
    const mine = orders.filter((o) => o.assignedToUserId === me.user.id && o.branch && !["completed", "cancelled"].includes(o.status)).map((o) => o.branch!);
    const branches = gis ? [...new Set([personalBranch(me.user.id), ...mine])].slice(0, MAX_OVERLAY_BRANCHES) : [];
    const overlays = await Promise.all(
      branches.map(async (branch) => {
        const [bn, bp, bs, bc] = await Promise.all([
          api.gis.nodes.list.query({ branch }),
          api.gis.pipes.list.query({ branch }),
          api.gis.structures.list.query({ branch }),
          api.gis.connections.list.query({ branch }),
        ]);
        const own = <T extends { branch: string }>(list: T[]) => list.filter((r) => r.branch === branch);
        return { nodes: own(bn), pipes: own(bp), structures: own(bs), connections: own(bc) };
      }),
    );
    const layered = <K extends keyof (typeof overlays)[number], T extends { id: string }>(base: T[], key: K) =>
      overlays.reduce((acc, o) => overlay(acc, o[key] as unknown as T[]), base);

    const previews = await Promise.allSettled(rows.map((r) => api.gis.reconcile.preview.query({ branch: r.branch })));

    network.setNodes(layered(n as AppNode[], "nodes"));
    network.setPipes(layered(p, "pipes"));
    network.setStructures(layered(st, "structures"));
    network.setConnections(layered(conn, "connections"));
    network.setDmas(d);
    network.setSubnetworks(sn);
    network.setConditionLogs(cond);
    network.setValveLogs(valves);
    network.setAreas(areaList);
    jobs.setKinds(jobKinds);
    jobs.setWorkOrders(orders);
    review.setBranches(rows.flatMap((r, i) => (previews[i]?.status === "fulfilled" ? [fromPreview(r, previews[i].value)] : [])));
    sync.setLastSyncedAt(new Date());
    // After the main pull: a failure here (Metering trouble) must not hide the rest of what was read.
    await pullJobMeters(me, abilities, orders).catch((err) => console.warn("Couldn't refresh the reading jobs' meters", err));
    await pullRounds(abilities).catch((err) => console.warn("Couldn't refresh the reading round", err));
  };

  /** The meter behind each open reading job, so a dial it cannot show is refused offline (M-12, NF-41). */
  const pullJobMeters = async (me: SessionMeta, abilities: Abilities, orders: WorkOrder[]) => {
    const targets = abilities.seeMeters ? jobMeterTargets(orders, me.user.id) : [];
    jobs.setJobMeters(
      await readJobMeters(targets, {
        installations: (servicePointId) => api.metering.installations.list.query({ servicePointId, limit: 1 }),
        meter: async (meterId) => (await api.metering.meters.get.query({ meterId })).meter,
      }),
    );
  };

  /** The route's reading tasks, with what the phone needs to validate offline (M-08). Nothing is stored that the server can derive. */
  const pullRounds = async (abilities: Abilities) => {
    if (!abilities.readings) {
      readings.setRounds([]);
      readings.setTasks([]);
      readings.setRules([]);
      return;
    }
    // First and on its own: a failure keeps the last value and does not stop the round.
    readings.setRules(await readPhotoRule(() => api.metering.readings.photoRule.query()));
    const [heads, routes] = await Promise.all([api.metering.snapshots.list.query({ limit: 100 }), api.hierarchy.routes.query({})]);
    const names = new Map(routes.map((r) => [r.id, r.name]));
    const latest = latestPerRoute(heads, 6);
    const nextRounds: Round[] = latest.map((h) => ({ id: h.id, routeId: h.routeId, routeName: names.get(h.routeId) ?? "Route", cycleDate: h.cycleDate }));
    const nextTasks: RoundTask[] = [];
    const lastByMeter = new Map(readings.lastRef.current.map((l) => [l.meterId, { value: l.value, readAt: l.readAt }]));
    for (const head of latest) {
      const server = await api.metering.snapshots.tasks.query({ snapshotId: head.id });
      const meterIds = [...new Set(server.flatMap((t) => (t.meterId ? [t.meterId] : [])))];
      const meters = new Map<string, { serial: string; dialDigits: number }>();
      const past = new Map<string, PastReading[]>();
      await inChunks(meterIds, 20, async (meterId) => {
        const [detail, list] = await Promise.all([api.metering.meters.get.query({ meterId }), api.metering.readings.list.query({ meterId, status: "valid", limit: 6 })]);
        meters.set(meterId, { serial: detail.meter.serial, dialDigits: detail.meter.dialDigits });
        past.set(meterId, list);
      });
      nextTasks.push(...assembleTasks(head, server, meters, past, lastByMeter));
    }
    readings.setRounds(nextRounds);
    // The queue and tasks as they are now, not as they were when this pull began: a visit recorded meanwhile must not vanish (U-02).
    // The cleared ids as they are now: a pull that began before a task was cleared must not bring it back.
    readings.setTasks((current) => mergeTasks(nextTasks, current, sync.queueRef.current, removedIds(readings.removedRef.current, "task")));
    // Task tombstones only matter while their snapshot is still the round on offer.
    readings.setRemoved((ts) => pruneTombstones(ts, new Set(nextRounds.map((r) => r.id)), Date.now()));
  };

  /** A session exists: find out who this is and load their world. Work that hasn't gone up yet stays as it is on the phone. */
  const enter = async () => {
    const { data, error } = await authClient.getSession();
    if (!data) {
      if (error && error.status !== 401) throw new Error("Couldn't check the session");
      throw new SessionEnded();
    }
    const [me, modules, orgs] = await Promise.all([
      api.access.me.query(),
      api.entitlements.list.query(),
      authClient.organization.list().then((r) => r.data ?? []),
    ]);
    const stored = dbRef.current ? null : openStore(data.user.id);
    void writeLastUser(data.user.id);
    const active = orgs.find((o) => o.id === data.session.activeOrganizationId);
    const meta: SessionMeta = {
      user: { id: data.user.id, name: data.user.name, username: (data.user as { username?: string | null }).username ?? "" },
      org: active ? { id: active.id, name: active.name, slug: active.slug } : session.meta.org,
      role: me.role,
      permissions: me.permissions,
      modules,
      level: workLevel(modules),
    };
    const abilities = abilitiesOf(meta.permissions, meta.level, meta.modules);
    const unsent = (stored ? stored.lists.queue : sync.queueRef.current).some(isUnsent);
    if (!unsent) await pull(meta, abilities);
    session.setMeta(meta);
    if (active) session.setSavedOrgCode(active.slug);
    inboxOrg.current = data.session.activeOrganizationId ?? "";
    session.setSignedIn(true);
  };

  /** Leaves the app's data on disk, ready for this person's next sign-in. Disconnects first so clearing the screen doesn't clear the disk. */
  const leave = () => {
    dbRef.current = null;
    savedLists.current = null;
    savedMeta.current = null;
    void clearLastUser();
    session.setSignedIn(false);
    session.setMeta(SIGNED_OUT);
    network.setNodes([]);
    network.setPipes([]);
    network.setStructures([]);
    network.setConnections([]);
    network.setDmas([]);
    network.setSubnetworks([]);
    network.setConditionLogs([]);
    network.setValveLogs([]);
    network.setAreas([]);
    jobs.setKinds([]);
    jobs.setWorkOrders([]);
    jobs.setJobMeters([]);
    review.setBranches([]);
    readings.setRounds([]);
    readings.setTasks([]);
    readings.setRules([]);
    readings.setRemoved([]);
    readings.setLastReadings([]);
    readings.setDoneToday([]);
    inboxOrg.current = "";
    inbox.write(() => EMPTY_INBOX);
    sync.setQueue([]);
    sync.setLastSyncedAt(null);
  };

  // Back from a restart. With a session and this person's data on the phone, open it straight away
  // and refresh behind it if there's a connection: field work can't wait for signal. Otherwise there's
  // nothing to show yet, so try the server, and fall through to sign-in if it can't be reached in time.
  useEffect(() => {
    void (async () => {
      const [cookie, lastUser] = await Promise.all([authClient.getCookie().catch(() => ""), readLastUser()]);
      if (cookie && lastUser) {
        const { meta } = openStore(lastUser);
        if (meta) {
          inboxOrg.current = meta.session.org.id;
          session.setSignedIn(true);
          session.setBooting(false);
          enter().catch((err: unknown) => {
            if (!isSessionEnded(err)) return; // no signal: carry on with what's on the phone
            leave();
            showToast("Please sign in again. Your unsent work is safe on this phone.");
          });
          return;
        }
      }
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, BOOT_TIMEOUT_MS));
      await Promise.race([cookie ? enter() : Promise.resolve(), timeout]).catch(() => {});
      session.setBooting(false);
    })();
    // Runs once, at launch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- signing in and out ---------- */

  const signIn: SessionValue["signIn"] = async ({ orgCode, identifier, password }) => {
    const code = normalizeOrganizationCode(orgCode);
    if (!code) return { ok: false, error: "Enter your organization code: letters and digits only, for example MAJISAFI." };
    const who = identifier.trim();
    const fetchOptions = { headers: { [ORGANIZATION_CODE_HEADER]: code } };
    try {
      const { data, error } = isEmailIdentifier(who)
        ? await authClient.signIn.email({ email: who, password, fetchOptions })
        : await authClient.signIn.username({ username: qualifiedUsername(code, who), password, fetchOptions });
      if (error) {
        return { ok: false, error: error.status === 429 ? "Too many attempts. Wait a minute and try again." : "Organization code, username or password is incorrect." };
      }
      void writeOrgCode(code.toUpperCase());
      if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) return { ok: false, error: "", needsTotp: true };
      await enter();
      return { ok: true };
    } catch {
      return { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
    }
  };

  const verifyTotp: SessionValue["verifyTotp"] = async (code): Promise<SignInResult> => {
    try {
      const { error } = await authClient.twoFactor.verifyTotp({ code });
      if (error) return { ok: false, error: "That code did not work. Check your authenticator app and try again." };
      await enter();
      return { ok: true };
    } catch {
      return { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
    }
  };

  /** Unsent work stays in this person's database and carries on when they sign back in. */
  const signOut = async () => {
    await authClient.signOut().catch(() => {});
    leave();
  };

  /* ---------- sync ---------- */

  /** Clear what the server has confirmed in full (P1b): reading tasks and completed orders; also keeps the day's list. */
  const settleNow = () => {
    const queue = sync.queueRef.current;
    const when = new Date();
    const before = { tasks: readings.tasksRef.current, removed: readings.removedRef.current, lastReadings: readings.lastRef.current, done: readings.doneRef.current };
    const next = settleTasks({ ...before, done: clearYesterday(before.done, when) }, queue, when);
    const orders = settleOrders(workOrdersRef.current, next.removed, queue, when);
    if (next.tasks !== before.tasks) {
      const keep = new Set(next.tasks.map((t) => t.id));
      readings.setTasks((cur) => cur.filter((t) => keep.has(t.id) || !before.tasks.some((b) => b.id === t.id)));
    }
    if (orders.orders !== workOrdersRef.current) {
      const keep = new Set(orders.orders.map((o) => o.id));
      jobs.setWorkOrders((cur) => cur.filter((o) => keep.has(o.id) || !workOrdersRef.current.some((b) => b.id === o.id)));
    }
    if (orders.removed !== before.removed) {
      readings.markRemoved(orders.removed);
    }
    if (next.lastReadings !== before.lastReadings) readings.setLastReadings(next.lastReadings);
    if (next.done !== before.done) readings.setDoneToday(next.done);
  };
  const workOrdersRef = useRef(jobs.workOrders);
  useLayoutEffect(() => {
    workOrdersRef.current = jobs.workOrders;
  }, [jobs.workOrders]);

  const syncNow = async () => {
    if (sync.syncing) return;
    if (!online) {
      showToast("You're in offline mode", "warning");
      return;
    }
    sync.setSyncing(true);
    sync.setProgress(null);
    void refreshNotices();
    // Oldest first: a log has to reach the server before the op that links it to a job.
    const due = sync.queueRef.current.filter(isUnsent).reverse();
    const run = await runQueue(
      due,
      transport,
      () => undefined,
      {
        // One state change per batch of items, not per item (NF-14): a day's thousand visits stay cheap to render and to save.
        applyBatch: (patches) => {
          const byId = new Map<string, ItemUpdate>(patches);
          const apply = (q: SyncItem[]) => q.map((i) => (byId.has(i.id) ? { ...i, ...byId.get(i.id)! } : i));
          // Also now, so the settling after the run sees the answers before the next render.
          sync.queueRef.current = apply(sync.queueRef.current);
          sync.setQueue(apply);
        },
        onProgress: (p) => sync.setProgress(p),
        shouldStop: () => !onlineRef.current,
      },
    );
    sync.setProgress(null);
    settleNow();
    // Confirmed work ages out so the phone's storage stays bounded.
    sync.setQueue((q) => pruneQueue(q, Date.now()));
    // Everything's up: read back what the server now says. Anything else would overwrite what hasn't gone yet.
    const pulled = !run.stoppedAt && !run.interrupted && run.failed === 0 && (await pull(session.meta, session.abilities).then(() => true, () => false));
    sync.setSyncing(false);
    const { message, cue } = syncMessage({ stopped: !!run.stoppedAt, pulled, sent: run.sent, refused: run.refused, conflicts: run.conflicts, failed: run.failed, interrupted: run.interrupted });
    showToast(message, cue);
  };

  const postBranch: ReviewValue["postBranch"] = async (name, resolutions, override = false) => {
    const b = review.branches.find((x) => x.branch === name);
    if (!b) return { status: "failed", message: "This set of changes is no longer available." };
    try {
      const res = await api.gis.reconcile.post.mutate({ branch: name, token: b.token, resolutions, override });
      if (res.status === "posted") await pull(session.meta, session.abilities);
      return res;
    } catch (err) {
      return { status: "failed", message: err instanceof Error ? err.message : "Couldn't reach the server." };
    }
  };

  const discardBranch: ReviewValue["discardBranch"] = async (name) => {
    try {
      await api.gis.reconcile.discard.mutate({ branch: name });
      await pull(session.meta, session.abilities);
      showToast("Changes discarded");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Couldn't reach the server");
    }
  };

  const seeNotices = (ids: readonly string[]) => {
    inbox.write((current) => markSeen(current, session.meta.org.id, ids, new Date()));
    void refreshNotices();
  };

  const actions = useActions({ signIn, verifyTotp, signOut, syncNow, postBranch, discardBranch, seeNotices });

  // Upload on its own when the connection comes back or the app returns to the foreground.
  const setDoneToday = readings.setDoneToday;
  const wasOnline = useRef(online);
  const unsentCount = sync.queue.filter(isUnsent).length;
  useEffect(() => {
    if (online && !wasOnline.current && unsentCount > 0 && session.signedIn) void actions.syncNow();
    wasOnline.current = online;
  }, [online, unsentCount, session.signedIn, actions]);
  // Right after a visit or edit is captured while online: send it without waiting for a button.
  const unsentSeen = useRef(unsentCount);
  const capturedWhileBusy = useRef(false);
  useEffect(() => {
    const before = unsentSeen.current;
    unsentSeen.current = unsentCount;
    // A visit captured while a sync was running waits for it to end, then goes once (a failed item does not loop).
    const send = shouldSendAfterCapture({ online, signedIn: session.signedIn, syncing: sync.syncing, unsentBefore: before, unsentNow: unsentCount });
    if (unsentCount > before && sync.syncing) capturedWhileBusy.current = true;
    if (send || (capturedWhileBusy.current && !sync.syncing && online && session.signedIn && unsentCount > 0)) {
      capturedWhileBusy.current = false;
      void actions.syncNow();
    }
  }, [unsentCount, online, session.signedIn, sync.syncing, actions]);
  // Signing in, opening the app and getting a connection back, whether or not there is work to upload.
  useEffect(() => {
    if (online && session.signedIn) void refreshNotices();
  }, [online, session.signedIn, refreshNotices]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      // A new local day: yesterday's finished visits go (P1b).
      if (state === "active") setDoneToday((d) => clearYesterday(d, new Date()));
      if (state === "active") void refreshNotices();
      if (state === "active" && session.signedIn && online && sync.queueRef.current.some(isUnsent)) void actions.syncNow();
    });
    return () => sub.remove();
  }, [session.signedIn, online, actions, sync.queueRef, setDoneToday, refreshNotices]);

  /* ---------- values ---------- */

  const sessionValue = useMemo<SessionValue>(
    () => ({
      ...session.meta,
      booting: session.booting,
      signedIn: session.signedIn,
      abilities: session.abilities,
      hasGis: session.hasGis,
      savedOrgCode: session.savedOrgCode,
      signIn: actions.signIn,
      verifyTotp: actions.verifyTotp,
      signOut: actions.signOut,
    }),
    [session.meta, session.booting, session.signedIn, session.abilities, session.hasGis, session.savedOrgCode, actions],
  );

  const syncValue = useMemo<SyncValue>(
    () => ({
      queue: sync.queue,
      pending: unsentCount,
      awaitingReview: sync.queue.filter((i) => i.status === "applied" && !i.reviewed && !FIELD_READING_KINDS.has(i.kind)).length,
      online,
      workOffline: sync.workOffline,
      setWorkOffline: sync.setWorkOffline,
      syncing: sync.syncing,
      progress: sync.progress,
      lastSyncedAt: sync.lastSyncedAt,
      syncNow: actions.syncNow,
      retryItem: sync.retryItem,
      discardItem: sync.discardItem,
    }),
    [sync.queue, unsentCount, online, sync.workOffline, sync.setWorkOffline, sync.syncing, sync.progress, sync.lastSyncedAt, actions, sync.retryItem, sync.discardItem],
  );

  const notificationsValue = useMemo<NotificationsValue>(() => {
    const notices = inboxView(inbox.inbox, session.meta.org.id);
    return { notices, unread: unreadIds(notices).length, markSeen: actions.seeNotices };
  }, [inbox.inbox, session.meta.org.id, actions]);

  const reviewValue = useMemo<ReviewValue>(
    () => ({ branches: review.branches, postBranch: actions.postBranch, discardBranch: actions.discardBranch }),
    [review.branches, actions],
  );

  return (
    <SessionContext.Provider value={sessionValue}>
      <NetworkContext.Provider value={network.value}>
        <JobsContext.Provider value={jobs.value}>
          <ReadingsContext.Provider value={readings.value}>
          <FieldContext.Provider value={field}>
            <ReviewContext.Provider value={reviewValue}>
              <SyncContext.Provider value={syncValue}>
                <ToastContext.Provider value={showToast}>
                  <NotificationsContext.Provider value={notificationsValue}>{children}</NotificationsContext.Provider>
                  {toast && (
                    <View pointerEvents="none" style={{ position: "absolute", top: insets.top + 8, left: 16, right: 16, zIndex: 100, alignItems: "center" }}>
                      <View style={{ borderRadius: 999, backgroundColor: c.foreground, paddingHorizontal: 16, paddingVertical: 12 }}>
                        <Text style={{ color: c.background, fontSize: 14, fontWeight: "500" }}>{toast}</Text>
                      </View>
                    </View>
                  )}
                </ToastContext.Provider>
              </SyncContext.Provider>
            </ReviewContext.Provider>
          </FieldContext.Provider>
          </ReadingsContext.Provider>
        </JobsContext.Provider>
      </NetworkContext.Provider>
    </SessionContext.Provider>
  );
}

export { useField } from "./field";
export { useJobs } from "./jobs";
export { useNetwork } from "./network";
export { useNotifications } from "./notifications";
export { useReadings } from "./readings";
export { useReview } from "./review";
export { useSession } from "./session";
export { useSync } from "./sync";
export { useToast } from "./toast";
