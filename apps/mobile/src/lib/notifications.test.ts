import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalesce, EMPTY_INBOX, inboxView, jobIdFromLink, markSeen, missingJobMessage, NOTICE_LIMIT, refreshInbox, unreadIds, type Inbox, type InboxServer, type Notice } from "./notifications";
import type { ServerNotice } from "./types";

const row = (id: string, day: number, readAt: Date | null = null): ServerNotice => ({
  id,
  topic: "work_orders.assigned",
  title: `${id} is assigned to you`,
  body: "Fix the leak",
  link: null,
  createdAt: new Date(Date.UTC(2026, 0, day)),
  readAt,
});
const notice = (id: string, day: number, orgId = "o1"): Notice => ({ ...row(id, day), orgId });
const at = new Date(Date.UTC(2026, 1, 1));

/** A server that keeps what was marked, like the real one. */
function fake(rows: ServerNotice[], fail: { markRead?: boolean; list?: boolean } = {}) {
  const marked: string[][] = [];
  const server: InboxServer = {
    async markRead(ids) {
      if (fail.markRead) throw new Error("offline");
      marked.push(ids);
      rows = rows.map((r) => (ids.includes(r.id) && !r.readAt ? { ...r, readAt: at } : r));
    },
    async list() {
      if (fail.list) throw new Error("offline");
      return rows;
    },
  };
  return { server, marked, fail };
}

function holder(start: Inbox, orgId = "o1") {
  let inbox = start;
  let stale = false;
  return {
    run: { orgId, read: () => inbox, write: (change: (i: Inbox) => Inbox) => void (inbox = change(inbox)), stale: () => stale },
    get: () => inbox,
    switchUser: () => void (stale = true),
  };
}

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("the inbox view", () => {
  it("shows this organization's notices, newest first", () => {
    const inbox: Inbox = { notices: [notice("a", 1), notice("b", 3), notice("x", 2, "o2")], reads: [] };
    expect(inboxView(inbox, "o1").map((n) => n.id)).toEqual(["b", "a"]);
    expect(inboxView(inbox, "o2").map((n) => n.id)).toEqual(["x"]);
  });

  it("marks only unread notices of this organization, once", () => {
    const inbox: Inbox = { notices: [notice("a", 1), { ...notice("b", 2), readAt: at }, notice("x", 2, "o2")], reads: [] };
    const next = markSeen(inbox, "o1", ["a", "b", "x", "unknown"], at);
    expect(next.reads).toEqual([{ id: "a", orgId: "o1", readAt: at }]);
    expect(unreadIds(inboxView(next, "o1"))).toEqual([]);
    expect(unreadIds(inboxView(next, "o2"))).toEqual(["x"]);
    expect(markSeen(next, "o1", ["a"], at)).toBe(next);
  });
});

describe("refreshing the inbox", () => {
  it("sends waiting reads, keeps them as read and forgets them", async () => {
    const s = fake([row("a", 1)]);
    const h = holder(markSeen({ notices: [notice("a", 1)], reads: [] }, "o1", ["a"], at));
    await refreshInbox(s.server, h.run);
    expect(s.marked).toEqual([["a"]]);
    expect(h.get().reads).toEqual([]);
    expect(h.get().notices).toEqual([{ ...row("a", 1, at), orgId: "o1" }]);
  });

  it("keeps a read that did not get through, still reads the list, and sends it next time", async () => {
    const s = fake([row("a", 1), row("b", 2)], { markRead: true });
    const h = holder(markSeen({ notices: [notice("a", 1)], reads: [] }, "o1", ["a"], at));
    await refreshInbox(s.server, h.run);
    expect(h.get().reads).toHaveLength(1);
    // The server still says unread; the phone does not go back on what the person saw.
    expect(unreadIds(inboxView(h.get(), "o1"))).toEqual(["b"]);
    s.fail.markRead = false;
    await refreshInbox(s.server, h.run);
    expect(s.marked).toEqual([["a"]]);
    expect(h.get().reads).toEqual([]);
  });

  it("keeps a confirmed read even when the list then fails", async () => {
    const s = fake([row("a", 1)], { list: true });
    const h = holder(markSeen({ notices: [notice("a", 1)], reads: [] }, "o1", ["a"], at));
    await expect(refreshInbox(s.server, h.run)).rejects.toThrow("offline");
    expect(h.get().reads).toEqual([]);
    expect(unreadIds(inboxView(h.get(), "o1"))).toEqual([]);
  });

  it("never sends an empty list of ids, which the server reads as everything", async () => {
    const s = fake([row("a", 1)]);
    await refreshInbox(s.server, holder(EMPTY_INBOX).run);
    expect(s.marked).toEqual([]);
  });

  it("sends many reads in batches the API accepts", async () => {
    const reads = Array.from({ length: NOTICE_LIMIT + 1 }, (_, i) => ({ id: `n${i}`, orgId: "o1", readAt: at }));
    const s = fake([]);
    await refreshInbox(s.server, holder({ notices: [], reads }).run);
    expect(s.marked.map((ids) => ids.length)).toEqual([NOTICE_LIMIT, 1]);
  });

  it("leaves another organization's reads waiting", async () => {
    const s = fake([]);
    const h = holder({ notices: [], reads: [{ id: "x", orgId: "o2", readAt: at }] });
    await refreshInbox(s.server, h.run);
    expect(s.marked).toEqual([]);
    expect(h.get().reads).toHaveLength(1);
  });

  it("keeps nothing from an answer that arrives after someone else signed in", async () => {
    const h = holder(EMPTY_INBOX);
    await refreshInbox({ markRead: async () => {}, list: async () => (h.switchUser(), [row("a", 1)]) }, h.run);
    expect(h.get()).toBe(EMPTY_INBOX);
  });
});

describe("coalesce", () => {
  it("runs once more after the current run, however many calls were made meanwhile", async () => {
    let runs = 0;
    let release = () => {};
    const call = coalesce(() => (++runs === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve()));
    const first = call();
    void call();
    void call();
    expect(runs).toBe(1);
    release();
    await first;
    expect(runs).toBe(2);
    await call();
    expect(runs).toBe(3);
  });

  it("runs again after a run that failed", async () => {
    let runs = 0;
    const call = coalesce(async () => {
      if (++runs === 1) throw new Error("offline");
    });
    await expect(call()).rejects.toThrow("offline");
    await call();
    expect(runs).toBe(2);
  });
});

describe("links", () => {
  const id = "0192f0c4-7a1b-7c3d-9e5f-1234567890ab";
  it("opens a job from its web link", () => {
    expect(jobIdFromLink(`/work-orders/${id}`)).toBe(id);
  });
  it("opens nothing for any other link", () => {
    for (const link of [null, "", "/exceptions", "/work-orders", "/work-orders/reviews", `/work-orders/${id}/edit`, `/accounts/${id}`]) expect(jobIdFromLink(link)).toBeNull();
  });
});

describe("a job that isn't on the phone", () => {
  const base = { seeJobs: true, online: true, refreshed: true, unsent: 0 };
  it("says why", () => {
    expect(missingJobMessage(base)).toContain("even after syncing");
    expect(missingJobMessage({ ...base, online: false, refreshed: false })).toContain("back online");
    expect(missingJobMessage({ ...base, refreshed: false, unsent: 2 })).toContain("waiting changes");
    expect(missingJobMessage({ ...base, refreshed: false })).toContain("signal");
    expect(missingJobMessage({ ...base, seeJobs: false })).toContain("aren't available");
  });
});
