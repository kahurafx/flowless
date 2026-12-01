import type { ReadingOutcome, ReadingQuality } from "@flowless/shared-types";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toUploadSpec } from "../lib/attachments";
import { now, uid } from "../lib/ids";
import { photoRuleRequired, type ReadingRule } from "../lib/photo-rule";
import { afterMeterChange, afterVisit, cleanTags, OUTCOME_LABEL, type Round, type RoundTask } from "../lib/readings";
import type { DoneVisit, LastReading, Tombstone } from "../lib/settle";
import { meterChangeOps, visitOps } from "../lib/sync/build";
import type { LocalFile } from "../lib/types";
import type { Enqueue } from "./sync";
import { useActions } from "./use-actions";

/**
 * The reading round (M-06 to M-09): the route's tasks cached for offline use, and the actions on
 * them. A visit updates the task on the phone at once and queues `metering.attempts.record` (with the
 * reading when it was read); a meter change queues `metering.installations.replace`. Both carry
 * client-minted ids, so a retried sync is safe.
 */
export type VisitInput = {
  task: RoundTask;
  outcome: ReadingOutcome;
  tags?: string[];
  note?: string;
  files?: LocalFile[];
  /** `read_ok` only. */
  reading?: { value: number; quality: ReadingQuality; rolloverConfirmed: boolean; position?: { latitude: number; longitude: number } };
};

export type MeterChangeInput = {
  task: RoundTask;
  newMeter: { id: string; serial: string; dialDigits: number };
  finalValue: number;
  finalRolloverConfirmed: boolean;
  initialValue: number;
  reason: string;
  /** The old meter's final dial. */
  files?: LocalFile[];
  /** The new meter's first dial. */
  initialFiles?: LocalFile[];
  position?: { latitude: number; longitude: number };
};

export type ReadingsValue = {
  rounds: Round[];
  tasks: RoundTask[];
  /** Today's visits the server has, read-only (P1b). Cleared at local midnight. */
  doneToday: DoneVisit[];
  /** M-04: the reading forms require a photo of the dial (`metering.photos`; true until the server says otherwise). */
  photoRequired: boolean;
  recordVisit: (input: VisitInput) => void;
  changeMeter: (input: MeterChangeInput) => void;
};

export const ReadingsContext = createContext<ReadingsValue | null>(null);
export function useReadings(): ReadingsValue {
  const v = useContext(ReadingsContext);
  if (!v) throw new Error("useReadings must be used inside <AppProvider>");
  return v;
}

export function useReadingsState(deps: { enqueue: Enqueue }) {
  const [rounds, setRounds] = useState<Round[]>([]);
  const [tasks, setTasks] = useState<RoundTask[]>([]);
  // Cleared-after-confirmation bookkeeping (P1b): ids not to bring back, the last reading per meter, and the day's list.
  const [removed, setRemoved] = useState<Tombstone[]>([]);
  const [lastReadings, setLastReadings] = useState<LastReading[]>([]);
  const [doneToday, setDoneToday] = useState<DoneVisit[]>([]);
  /** The photo rule as last pulled, kept for offline use. */
  const [rules, setRules] = useState<ReadingRule[]>([]);
  /** Record the tombstones now and for a pull that applies later than it began. */
  const markRemoved = (ts: Tombstone[]) => {
    removedRef.current = ts;
    setRemoved(ts);
  };
  const removedRef = useRef(removed);
  const lastRef = useRef(lastReadings);
  const tasksRef = useRef(tasks);
  const doneRef = useRef(doneToday);
  useLayoutEffect(() => {
    removedRef.current = removed;
    lastRef.current = lastReadings;
    tasksRef.current = tasks;
    doneRef.current = doneToday;
  }, [removed, lastReadings, tasks, doneToday]);

  const patch = (id: string, change: (t: RoundTask) => RoundTask) => setTasks((ts) => ts.map((t) => (t.id === id ? change(t) : t)));

  const recordVisit: ReadingsValue["recordVisit"] = ({ task, outcome, tags = [], note = "", files = [], reading }) => {
    const at = now();
    // A photo goes with any visit: on the reading when there is one, otherwise on the visit itself (file subject reading_attempt).
    const specs = files.map(toUploadSpec);
    patch(task.id, (t) => afterVisit(t, outcome));
    deps.enqueue(
      {
        kind: outcome === "read_ok" ? "reading" : "attempt",
        assetId: null,
        key: task.servicePointId,
        taskId: task.id,
        title: outcome === "read_ok" ? "Meter reading" : OUTCOME_LABEL[outcome],
        assetName: task.accountNumber ?? "Service point",
        detail: outcome === "read_ok" && reading ? `Dial ${reading.value}` : cleanTags(tags).join(", ") || OUTCOME_LABEL[outcome],
      },
      visitOps({
        attemptId: uid(),
        servicePointId: task.servicePointId,
        outcome,
        tags: cleanTags(tags),
        note: note.trim(),
        attemptedAt: at,
        cycleDate: task.cycleDate,
        ...(outcome === "read_ok" && reading ? { reading: { id: uid(), ...reading } } : {}),
        files: specs,
      }),
    );
  };

  const changeMeter: ReadingsValue["changeMeter"] = (input) => {
    const { task, newMeter } = input;
    if (!task.meterId) return;
    const at = now();
    patch(task.id, (t) => afterMeterChange(t, newMeter, { value: input.initialValue, readAt: new Date(at) }));
    deps.enqueue(
      { kind: "meter", assetId: null, key: task.servicePointId, taskId: task.id, title: "Meter change", assetName: task.accountNumber ?? "Service point", detail: `${task.meter?.serial ?? "Old meter"} to ${newMeter.serial}` },
      meterChangeOps({
        id: uid(),
        oldMeterId: task.meterId,
        newMeterId: newMeter.id,
        replacedAt: at,
        reason: input.reason.trim(),
        final: { id: uid(), value: input.finalValue, rolloverConfirmed: input.finalRolloverConfirmed, ...(input.position ? { position: input.position } : {}) },
        initial: { id: uid(), value: input.initialValue, ...(input.position ? { position: input.position } : {}) },
        files: (input.files ?? []).map(toUploadSpec),
        initialFiles: (input.initialFiles ?? []).map(toUploadSpec),
      }),
    );
  };

  const actions = useActions({ recordVisit, changeMeter });
  const photoRequired = photoRuleRequired(rules);
  const value = useMemo<ReadingsValue>(() => ({ rounds, tasks, doneToday, photoRequired, ...actions }), [rounds, tasks, doneToday, photoRequired, actions]);
  return { value, rules, setRules, setRounds, setTasks, removed, setRemoved, markRemoved, removedRef, lastReadings, setLastReadings, lastRef, tasksRef, doneRef, doneToday, setDoneToday };
}
