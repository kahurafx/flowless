import type { ServerNotice } from "./types";

/*
 * The member's in-app notifications (K-07) as this phone holds them. Pure, so it is tested in Node.
 *
 * Marking as read is local-first and deliberately NOT part of the field sync queue: a queued item that
 * fails holds up the jobs behind it and stops the lists being re-read. The ids wait in their own list,
 * are sent on every refresh and are dropped only once the server has answered. `markRead` only touches
 * unread rows, so sending the same ids again is safe.
 */

/** The list is the newest this many (the API's maximum); `markRead` takes as many ids at once. */
export const NOTICE_LIMIT = 100;

/** Rows are tagged with the organization: the phone's database is per person, and a person may belong to two. */
export type Notice = ServerNotice & { orgId: string };
/** Read on this phone, not yet known to the server. */
export type PendingRead = { id: string; orgId: string; readAt: Date };
export type Inbox = { notices: Notice[]; reads: PendingRead[] };
export const EMPTY_INBOX: Inbox = { notices: [], reads: [] };

/** What the screens show: this organization's notices, newest first, with the phone's own reads applied. */
export function inboxView(inbox: Inbox, orgId: string): Notice[] {
  const local = new Map(inbox.reads.filter((r) => r.orgId === orgId).map((r) => [r.id, r.readAt]));
  return inbox.notices
    .filter((n) => n.orgId === orgId)
    .map((n) => (n.readAt || !local.has(n.id) ? n : { ...n, readAt: local.get(n.id)! }))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export const unreadIds = (view: readonly Notice[]) => view.flatMap((n) => (n.readAt ? [] : [n.id]));

/** The person has seen these. The same object when none of them was unread. */
export function markSeen(inbox: Inbox, orgId: string, ids: readonly string[], at: Date): Inbox {
  const unread = new Set(unreadIds(inboxView(inbox, orgId)));
  const added = ids.filter((id) => unread.has(id)).map((id) => ({ id, orgId, readAt: at }));
  return added.length === 0 ? inbox : { ...inbox, reads: [...inbox.reads, ...added] };
}

/** The server has these as read now: stop sending them, and keep showing them as read. */
function confirmReads(inbox: Inbox, ids: readonly string[]): Inbox {
  const sent = new Map(inbox.reads.filter((r) => ids.includes(r.id)).map((r) => [r.id, r.readAt]));
  return {
    notices: inbox.notices.map((n) => (n.readAt || !sent.has(n.id) ? n : { ...n, readAt: sent.get(n.id)! })),
    reads: inbox.reads.filter((r) => !sent.has(r.id)),
  };
}

export type InboxServer = { list: () => Promise<ServerNotice[]>; markRead: (ids: string[]) => Promise<unknown> };
export type InboxRun = {
  /** The organization of the signed-in session. */
  orgId: string;
  read: () => Inbox;
  write: (change: (inbox: Inbox) => Inbox) => void;
  /** True once someone else is signed in: nothing more is sent or kept. */
  stale: () => boolean;
};

/**
 * Sends the waiting reads, then replaces the cached list with the server's. A read that does not get
 * through waits for next time and does not stop the list being read. Throws only if the list can't be read.
 */
export async function refreshInbox(server: InboxServer, run: InboxRun): Promise<void> {
  const waiting = run
    .read()
    .reads.filter((r) => r.orgId === run.orgId)
    .map((r) => r.id);
  for (let i = 0; i < waiting.length; i += NOTICE_LIMIT) {
    if (run.stale()) return;
    // Never empty: the server reads a call with no ids as "mark everything".
    const ids = waiting.slice(i, i + NOTICE_LIMIT);
    try {
      await server.markRead(ids);
    } catch (err) {
      console.warn("Couldn't mark notifications as read", err);
      break;
    }
    if (run.stale()) return;
    run.write((inbox) => confirmReads(inbox, ids));
  }
  if (run.stale()) return;
  const rows = await server.list();
  if (run.stale()) return;
  run.write((inbox) => ({ ...inbox, notices: rows.map((n) => ({ ...n, orgId: run.orgId })) }));
}

/** One run at a time; calls made meanwhile add one more run after it, so an older answer never lands last. */
export function coalesce(task: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  const loop = async () => {
    try {
      do {
        again = false;
        await task();
      } while (again);
    } finally {
      running = null;
    }
  };
  return () => {
    if (running) again = true;
    else running = loop();
    return running;
  };
}

const JOB_LINK = /^\/work-orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The job a notice is about. Links are web paths; only a work order's own page opens something here. */
export const jobIdFromLink = (link: string | null) => link?.match(JOB_LINK)?.[1] ?? null;

/** Why a notice's job can't be opened. `refreshed`: the job list was re-read after the tap. */
export function missingJobMessage(s: { seeJobs: boolean; online: boolean; refreshed: boolean; unsent: number }): string {
  if (!s.seeJobs) return "Jobs aren't available to you in this app.";
  if (!s.online) return "This job isn't on this phone. Sync when you're back online to get it.";
  if (!s.refreshed && s.unsent > 0) return "This job isn't on this phone, and the job list can't refresh until your waiting changes have uploaded. See the Sync screen.";
  if (!s.refreshed) return "This job isn't on this phone and couldn't be fetched. Try again when you have signal.";
  return "This job isn't on this phone, even after syncing. It may be finished, cancelled or given to someone else.";
}
