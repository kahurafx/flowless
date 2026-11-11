import { useRouter } from "expo-router";
import { Gauge } from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { Card, Chip, EmptyState, Header, Row, Screen, SearchField, StatusPill, Text } from "../../components/ui";
import { countByState, orderTasks, OUTCOME_LABEL, searchTasks, type RoundTask, type TaskState } from "../../lib/readings";
import { usePullToRefresh } from "../../lib/refresh";
import { visibleDone, type DoneVisit } from "../../lib/settle";
import type { Tone } from "../../lib/work-orders";
import { useReadings, useSession } from "../../state/app";

const STATE: Record<TaskState, { label: string; tone: Tone }> = {
  to_read: { label: "To read", tone: "info" },
  read: { label: "Read", tone: "ok" },
  missed: { label: "Missed", tone: "warn" },
};

/** One row. Memoized and free of per-row work, so a route of thousands scrolls on a low-end phone (NF-41). */
const TaskRow = memo(function TaskRow({ task: t, onOpen }: { task: RoundTask; onOpen: (id: string) => void }) {
  const s = STATE[t.state];
  return (
    <Row onPress={() => onOpen(t.id)} accessibilityLabel={`${t.customerName ?? t.accountNumber ?? "Service point"}, ${s.label}`}>
      <View style={{ width: 40, alignItems: "center" }}>
        <Text bold tone="muted">
          {t.walkingSequence ?? "-"}
        </Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text bold numberOfLines={1}>
          {t.customerName ?? t.accountNumber ?? `Service point ${t.servicePointId.slice(0, 8)}`}
        </Text>
        <Text v="small" tone="muted" numberOfLines={1}>
          {t.customerName && t.accountNumber ? `${t.accountNumber} · ` : ""}
          {t.address ?? (t.meter ? `Meter ${t.meter.serial}` : "No meter on the phone")}
          {t.previous ? ` · last ${t.previous.value}` : ""}
          {t.lastOutcome && t.lastOutcome !== "read_ok" ? ` · ${OUTCOME_LABEL[t.lastOutcome]}` : ""}
        </Text>
      </View>
      <StatusPill label={t.pending ? `${s.label} (unsent)` : s.label} tone={s.tone} />
    </Row>
  );
});

/** A finished visit, read-only: synced today. A read has left the task list; a miss shows as a miss and its task stays open for a retry (display data only). */
const DoneRow = memo(function DoneRow({ visit: v, open }: { visit: DoneVisit; open: boolean }) {
  const time = new Date(v.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <Row accessibilityLabel={`${v.customerName ?? v.accountNumber ?? "Service point"}, done at ${time}`}>
      <View style={{ flex: 1 }}>
        <Text bold numberOfLines={1}>
          {v.customerName ?? v.accountNumber ?? "Service point"}
        </Text>
        <Text v="small" tone="muted" numberOfLines={1}>
          {v.customerName && v.accountNumber ? `${v.accountNumber} · ` : ""}
          {v.address ?? (v.meterSerial ? `Meter ${v.meterSerial}` : "")}
          {` · ${v.value !== null ? `Dial ${v.value}` : OUTCOME_LABEL[v.outcome]} · ${time}`}
        </Text>
      </View>
      {v.value === null && open ? <StatusPill label="Missed, still to read" tone="warn" /> : <StatusPill label={v.sync === "synced" ? "Synced" : "Under review"} tone={v.sync === "synced" ? "ok" : "warn"} />}
    </Row>
  );
});

/** The route's reading tasks for the cycle (M-08), kept on the phone so the round works without signal. */
export default function ReadingRound() {
  const router = useRouter();
  const refreshControl = usePullToRefresh();
  const { abilities } = useSession();
  const { rounds, tasks, doneToday } = useReadings();
  const [routeId, setRouteId] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskState | "all" | "done">("all");
  const [query, setQuery] = useState("");

  const round = rounds.find((r) => r.routeId === routeId) ?? rounds[0];
  const inRound = useMemo(() => tasks.filter((t) => t.snapshotId === round?.id), [tasks, round?.id]);
  const counts = countByState(inRound);
  const shown = useMemo(() => orderTasks(searchTasks(inRound.filter((t) => filter === "all" || filter === "done" || t.state === filter), query)), [inRound, filter, query]);

  // Checked on every render, so a list left open past midnight empties without waiting for the next foreground.
  const done = visibleDone(doneToday, new Date());
  const openTaskIds = useMemo(() => new Set(tasks.map((t) => t.id)), [tasks]);

  const open = useCallback((id: string) => router.push({ pathname: "/reading/[taskId]", params: { taskId: id } }), [router]);
  const renderItem = useCallback(({ item }: { item: RoundTask }) => <TaskRow task={item} onOpen={open} />, [open]);

  if (!abilities.readings) {
    return (
      <Screen edges={["top", "bottom"]}>
        <Header title="Reading round" />
        <EmptyState icon={Gauge} title="Not available" body="Meter reading is not licensed, or your role cannot capture readings." />
      </Screen>
    );
  }


  return (
    <Screen edges={["top", "bottom"]}>
      <Header title="Reading round" subtitle={round ? `${round.routeName} · cycle ${round.cycleDate}` : undefined} />
      {rounds.length === 0 ? (
        <EmptyState icon={Gauge} title="No round on the phone" body="Reading tasks appear once the office has taken the route's eligibility snapshot. Sync while online to fetch them." />
      ) : (
        <>
          <View style={{ gap: 10, paddingHorizontal: 16, paddingBottom: 8 }}>
            {rounds.length > 1 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {rounds.map((r) => (
                  <Chip key={r.id} label={r.routeName} active={r.id === round?.id} onPress={() => setRouteId(r.routeId)} />
                ))}
              </View>
            )}
            <SearchField value={query} onChangeText={setQuery} placeholder="Account, meter serial or service point" />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Chip label={`All ${inRound.length}`} active={filter === "all"} onPress={() => setFilter("all")} />
              <Chip label={`To read ${counts.to_read}`} active={filter === "to_read"} onPress={() => setFilter("to_read")} />
              <Chip label={`Missed ${counts.missed}`} active={filter === "missed"} onPress={() => setFilter("missed")} />
              <Chip label={`Read ${counts.read}`} active={filter === "read"} onPress={() => setFilter("read")} />
              <Chip label={`Done today ${done.length}`} active={filter === "done"} onPress={() => setFilter("done")} />
            </View>
          </View>
          <Card style={{ flex: 1, marginHorizontal: 16, marginBottom: 12, overflow: "hidden" }}>
            {filter === "done" ? (
              <FlatList
                data={done}
                keyExtractor={(v) => v.id}
                renderItem={({ item }) => <DoneRow visit={item} open={!!item.taskId && openTaskIds.has(item.taskId)} />}
                refreshControl={refreshControl}
                ListEmptyComponent={<EmptyState icon={Gauge} title="Nothing yet today" body="Visits the server has received show here until midnight." />}
              />
            ) : (
            <FlatList
              data={shown}
              keyExtractor={(t) => t.id}
              renderItem={renderItem}
              refreshControl={refreshControl}
              keyboardShouldPersistTaps="handled"
              initialNumToRender={14}
              maxToRenderPerBatch={14}
              windowSize={7}
              updateCellsBatchingPeriod={60}
              removeClippedSubviews
              ListEmptyComponent={<EmptyState icon={Gauge} title="Nothing here" body={query ? "No service point matches your search." : "No tasks in this list."} />}
            />
            )}
          </Card>
        </>
      )}
    </Screen>
  );
}
