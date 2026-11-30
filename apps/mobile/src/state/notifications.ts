import { createContext, useCallback, useContext, useRef, useState } from "react";
import { EMPTY_INBOX, type Inbox, type Notice } from "../lib/notifications";

/**
 * The notifications area (K-07): this member's in-app notices, cached for reading offline. Refreshing
 * (which also sends the reads waiting here) lives in the provider, apart from the field sync queue.
 */
export type NotificationsValue = {
  /** This organization's notices, newest first. */
  notices: Notice[];
  unread: number;
  /** The person has seen these: read at once on the phone, told to the server when it can be. */
  markSeen: (ids: readonly string[]) => void;
};

export const NotificationsContext = createContext<NotificationsValue | null>(null);
export function useNotifications(): NotificationsValue {
  const v = useContext(NotificationsContext);
  if (!v) throw new Error("useNotifications must be used inside <AppProvider>");
  return v;
}

export function useInboxState() {
  const [inbox, setInbox] = useState<Inbox>(EMPTY_INBOX);
  /** Updated with every write, so a refresh started right after one sees it before the next render. */
  const ref = useRef(inbox);
  const read = useCallback(() => ref.current, []);
  const write = useCallback((change: (inbox: Inbox) => Inbox) => {
    ref.current = change(ref.current);
    setInbox(ref.current);
  }, []);
  return { inbox, read, write };
}
