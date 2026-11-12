import { useRouter } from "expo-router";
import { CircleCheck, Cloud, CloudOff, GitPullRequest, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react-native";
import { memo, useMemo } from "react";
import { Alert, FlatList, View } from "react-native";
import { Button, Card, EmptyState, Header, Screen, SectionHeader, StatusPill, Text } from "../../components/ui";
import { timeAgo } from "../../lib/format";
import { usePullToRefresh } from "../../lib/refresh";
import type { SyncItem, SyncStatus } from "../../lib/sync/ops";
import { summarize } from "../../lib/sync/prune";
import { useTheme } from "../../lib/theme";
import type { Tone } from "../../lib/work-orders";
import { useSession, useSync } from "../../state/app";

const OUTCOME: Record<SyncStatus, { label: string; tone: Tone; hint?: string }> = {
  queued: { label: "Waiting", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  applied: { label: "Saved", tone: "ok" },
  unchanged: { label: "No change needed", tone: "neutral" },
  stale: { label: "Kept as history", tone: "warn", hint: "The record is kept, but the asset wasn't changed: something newer already exists, or you can't change it there." },
  replayed: { label: "Already received", tone: "neutral" },
  conflict: { label: "Under review", tone: "warn", hint: "Synced. A reading already exists for this cycle, so yours is kept but not used for billing yet, and flagged for a supervisor to review. Nothing was lost." },
  rejected: { label: "Couldn't apply", tone: "danger", hint: "The server said no. Try again, discard it, or ask your supervisor." },
  dropped: { label: "Dropped", tone: "neutral", hint: "This was discarded and won't be sent." },
};

const ItemRow = memo(function ItemRow({ item }: { item: SyncItem }) {
  const { retryItem, discardItem, syncNow } = useSync();
  const o = OUTCOME[item.status];
  const confirmDiscard = () =>
    Alert.alert("Discard this?", "It won't reach the server, and any photos with it are removed from this phone.", [
      { text: "Keep it", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: () => discardItem(item.id) },
    ]);
  return (
    <View style={{ gap: 6, paddingHorizontal: 16, paddingVertical: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flex: 1 }}>
          <Text bold>
            {item.title} · {item.assetName}
          </Text>
          <Text v="small" tone="muted">
            {item.detail} · {timeAgo(item.at)}
            {item.status === "failed" && item.tries ? ` · tried ${item.tries}×` : ""}
            {item.status === "failed" && item.progress && item.progress.opsDone > 0 ? ` · ${item.progress.opsDone} of ${item.ops?.length ?? "?"} steps done` : ""}
          </Text>
        </View>
        <StatusPill label={o.label} tone={o.tone} />
      </View>
      {item.error ? (
        <Text v="small" tone="danger">
          {item.error}
        </Text>
      ) : o.hint ? (
        <Text v="small" tone="muted">
          {o.hint}
        </Text>
      ) : null}
      {item.status === "failed" || item.status === "rejected" ? (
        <View style={{ marginTop: 4, flexDirection: "row", gap: 8 }}>
          <Button
            label="Try again"
            variant="secondary"
            icon={RefreshCw}
            compact
            onPress={() => {
              retryItem(item.id);
              void syncNow();
            }}
            style={{ flex: 1 }}
          />
          <Button label="Discard" variant="ghost" compact onPress={confirmDiscard} style={{ flex: 1 }} />
        </View>
      ) : null}
    </View>
  );
});

type Row = { key: string; kind: "title"; title: string } | { key: string; kind: "item"; item: SyncItem } | { key: string; kind: "empty"; icon: LucideIcon; text: string };

function rowsFor(title: string, icon: LucideIcon, items: readonly SyncItem[], empty: string): Row[] {
  return [{ key: `t-${title}`, kind: "title", title }, ...(items.length === 0 ? [{ key: `e-${title}`, kind: "empty" as const, icon, text: empty }] : items.map((item) => ({ key: item.id, kind: "item" as const, item })))];
}

export default function SyncScreen() {
  const refreshControl = usePullToRefresh();
  const router = useRouter();
  const { c } = useTheme();
  const { abilities } = useSession();
  const { queue, pending, awaitingReview, online, syncing, progress, syncNow, lastSyncedAt } = useSync();

  const summary = useMemo(() => summarize(queue), [queue]);
  const rows = useMemo(() => {
    const needsPerson = (i: SyncItem) => i.status === "queued" || i.status === "failed" || i.status === "rejected";
    const onDevice = queue.filter(needsPerson);
    const done = queue.filter((i) => !needsPerson(i) && i.status !== "dropped");
    return [...rowsFor("On this phone", CircleCheck, onDevice, "Nothing waiting to upload"), ...rowsFor("Recently sent", CircleCheck, done, "Nothing sent yet")];
  }, [queue]);
  const waitingReview = useMemo(() => queue.filter((i) => i.status === "applied" && !i.reviewed && i.kind !== "reading" && i.kind !== "attempt" && i.kind !== "meter"), [queue]);

  const header = (
    <>
      <Card style={{ gap: 12, padding: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center", borderRadius: 14, backgroundColor: online ? c.successSoft : c.warningSoft }}>
            {online ? <Cloud size={22} color={c.success} /> : <CloudOff size={22} color={c.warning} />}
          </View>
          <View style={{ flex: 1 }}>
            <Text v="lead" bold>
              {online ? "You're online" : "You're offline"}
            </Text>
            <Text v="small" tone="muted">
              {online ? `Last synced ${timeAgo(lastSyncedAt)}` : "Changes are saved on this phone until you reconnect."}
            </Text>
          </View>
        </View>
        {syncing && progress ? (
          <View style={{ gap: 6 }}>
            <View style={{ height: 8, borderRadius: 4, backgroundColor: c.border, overflow: "hidden" }}>
              <View style={{ height: 8, width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`, backgroundColor: c.primary }} />
            </View>
            <Text v="small" tone="muted">
              {progress.done} of {progress.total} sent
            </Text>
          </View>
        ) : null}
        <Text v="small" tone="muted">
          {summary.waiting} waiting · {summary.failed} failed · {summary.rejected} refused · {summary.underReview} under review · {summary.sent} sent
        </Text>
        <Button label={syncing ? "Syncing…" : pending > 0 ? `Upload ${pending} change${pending === 1 ? "" : "s"}` : "Sync now"} icon={RefreshCw} loading={syncing} disabled={!online} onPress={syncNow} />
      </Card>
      {awaitingReview > 0 || waitingReview.length > 0 || abilities.post ? (
        <>
          <SectionHeader title="Waiting for review" />
          <Card style={{ gap: 12, padding: 16 }}>
            {abilities.post && <Button label="See what's under review" variant="secondary" compact onPress={() => router.push("/review")} />}
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
              <GitPullRequest size={20} color={c.primary} style={{ marginTop: 2 }} />
              <Text style={{ flex: 1 }}>
                {awaitingReview > 0
                  ? `${awaitingReview} of your changes reached the server. An engineer reviews edits to the network before they appear on the live map for everyone.`
                  : "Everything you've sent has been reviewed."}
              </Text>
            </View>
          </Card>
        </>
      ) : null}
    </>
  );

  return (
    <Screen edges={["top", "bottom"]}>
      <Header title="Sync" />
      <FlatList
        data={rows}
        keyExtractor={(r) => r.key}
        refreshControl={refreshControl}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}
        ListHeaderComponent={header}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={7}
        removeClippedSubviews
        renderItem={({ item: r }) =>
          r.kind === "title" ? (
            <SectionHeader title={r.title} />
          ) : r.kind === "empty" ? (
            <Card style={{ overflow: "hidden" }}>
              <EmptyState icon={r.icon} title={r.text} />
            </Card>
          ) : (
            <View style={{ backgroundColor: c.card, borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderColor: c.border }}>
              <ItemRow item={r.item} />
            </View>
          )
        }
        ListFooterComponent={
          <View style={{ marginTop: 24, flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: 4 }}>
            <TriangleAlert size={16} color={c.input} style={{ marginTop: 2 }} />
            <Text v="small" tone="faint" style={{ flex: 1 }}>
              Unsent work is saved on this phone, even if the app closes. If something goes wrong sending, it stays here until it goes through or you discard it.
            </Text>
          </View>
        }
      />
    </Screen>
  );
}
