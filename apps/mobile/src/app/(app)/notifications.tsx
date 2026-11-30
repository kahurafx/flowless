import { useFocusEffect, useRouter } from "expo-router";
import { Bell, ChevronRight } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, View } from "react-native";
import { Divider, EmptyState, Header, Screen, Text } from "../../components/ui";
import { timeAgo } from "../../lib/format";
import { jobIdFromLink, missingJobMessage, unreadIds, type Notice } from "../../lib/notifications";
import { usePullToRefresh } from "../../lib/refresh";
import { useTheme } from "../../lib/theme";
import { useJobs, useNotifications, useSession, useSync } from "../../state/app";

/** A job being fetched because a notice pointed at it and the phone didn't have it. */
type Looking = { noticeId: string; jobId: string; since: Date | null; synced: boolean };

function NoticeRow({ notice, unread, busy, onPress }: { notice: Notice; unread: boolean; busy: boolean; onPress?: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress || busy}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityLabel={`${unread ? "Unread. " : ""}${notice.title}. ${notice.body}. ${timeAgo(notice.createdAt)}`}
      accessibilityState={{ busy }}
      style={({ pressed }) => [{ minHeight: 64, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 14, backgroundColor: unread ? c.accent : "transparent" }, pressed && { opacity: 0.7 }]}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: unread ? c.primary : "transparent" }} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text bold={unread}>{notice.title}</Text>
        {notice.body ? (
          <Text v="small" tone="muted">
            {notice.body}
          </Text>
        ) : null}
        <Text v="caption" tone="muted">
          {timeAgo(notice.createdAt)}
        </Text>
      </View>
      {busy ? <ActivityIndicator color={c.primary} /> : onPress ? <ChevronRight size={18} color={c.input} /> : null}
    </Pressable>
  );
}

export default function NotificationsScreen() {
  const refreshControl = usePullToRefresh();
  const router = useRouter();
  const { abilities } = useSession();
  const { notices, markSeen } = useNotifications();
  const { workOrders } = useJobs();
  const { online, syncing, syncNow, pending, lastSyncedAt } = useSync();
  /** Unread when shown on this visit: they stay marked out while the screen is open, though already read. */
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [looking, setLooking] = useState<Looking | null>(null);

  // Seen is read. Only while the screen is in front: a notice arriving behind a job stays unread.
  const unread = unreadIds(notices).join(",");
  useFocusEffect(
    useCallback(() => {
      if (!unread) return;
      const ids = unread.split(",");
      setFresh((s) => new Set([...s, ...ids]));
      markSeen(ids);
    }, [unread, markSeen]),
  );

  const openJob = (id: string) => router.push({ pathname: "/work-order/[id]", params: { id } });
  const cannot = (jobId: string, refreshed: boolean) =>
    Alert.alert("Can't open this job", missingJobMessage({ seeJobs: abilities.seeJobs, online, refreshed, unsent: pending }));

  const open = (noticeId: string, jobId: string) => {
    setFresh((s) => new Set([...s].filter((x) => x !== noticeId)));
    if (abilities.seeJobs && workOrders.some((o) => o.id === jobId)) return openJob(jobId);
    if (!abilities.seeJobs || !online) return cannot(jobId, false);
    setLooking({ noticeId, jobId, since: lastSyncedAt, synced: false });
    // Only if it is still the one wanted: a later tap replaces it.
    void syncNow().finally(() => setLooking((l) => (l?.jobId === jobId ? { ...l, synced: true } : l)));
  };

  // After the sync's answers are on screen: open the job, or say why not. A sync already running is waited for.
  useEffect(() => {
    if (!looking?.synced || syncing) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLooking(null);
    if (workOrders.some((o) => o.id === looking.jobId)) openJob(looking.jobId);
    else cannot(looking.jobId, lastSyncedAt !== looking.since);
    // Runs when the search ends; the rest is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [looking, syncing]);

  return (
    <Screen edges={["top", "bottom"]}>
      <Header title="Notifications" subtitle={online ? undefined : "Offline. Showing what this phone saved"} />
      <FlatList
        data={notices}
        keyExtractor={(n) => n.id}
        extraData={[fresh, looking]}
        refreshControl={refreshControl}
        contentContainerStyle={{ paddingBottom: 32 }}
        ItemSeparatorComponent={Divider}
        renderItem={({ item }) => {
          const jobId = jobIdFromLink(item.link);
          return <NoticeRow notice={item} unread={fresh.has(item.id) || !item.readAt} busy={looking?.noticeId === item.id} onPress={jobId ? () => open(item.id, jobId) : undefined} />;
        }}
        ListEmptyComponent={<EmptyState icon={Bell} title="No notifications" body="Jobs given to you show up here." />}
      />
    </Screen>
  );
}
