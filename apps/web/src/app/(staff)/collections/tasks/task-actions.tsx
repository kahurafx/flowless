"use client";

import { CheckIcon, MessageSquarePlusIcon, PlayIcon, UserPlusIcon, XIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { STAFF_OUTCOMES, TASK_OUTCOME_LABELS, taskSteps } from "@/lib/collection-tasks-view";
import type { TaskStatus } from "@flowless/shared-types";
import { assignTaskAction, cancelTaskAction, completeTaskAction, noteTaskAction, startTaskAction } from "./actions";

const outcomeOptions = STAFF_OUTCOMES.map((value) => ({ value, label: TASK_OUTCOME_LABELS[value] }));

/** A fresh idempotency id for every opening of a dialog, so a retried submit replays and a new attempt is new. */
function useEventId() {
  const [eventId, setEventId] = useState("");
  return { eventId, mint: () => setEventId(crypto.randomUUID()) };
}

/**
 * D-01: the steps of a collector task. What is offered follows the task's status (wayfinding that mirrors the
 * API's rules); the procedure decides. Hidden entirely without `collections:manage`.
 */
export function TaskActions({ id, status, assigneeUserId, people }: { id: string; status: TaskStatus; assigneeUserId: string | null; people: { id: string; name: string }[] }) {
  const steps = taskSteps(status);
  if (steps.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Task steps">
      {steps.includes("assign") && <AssignDialog id={id} current={assigneeUserId} people={people} />}
      {steps.includes("start") && <StartButton id={id} />}
      {steps.includes("note") && <NoteDialog id={id} />}
      {steps.includes("complete") && <CompleteDialog id={id} />}
      {steps.includes("cancel") && <CancelDialog id={id} />}
    </div>
  );
}

function StartButton({ id }: { id: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await startTaskAction({ id, eventId: crypto.randomUUID() });
          if (result.error) toast.error(result.error);
          else toast.success("Task started");
        })
      }
    >
      <PlayIcon />
      Start
    </Button>
  );
}

function AssignDialog({ id, current, people }: { id: string; current: string | null; people: { id: string; name: string }[] }) {
  const { eventId, mint } = useEventId();
  const [who, setWho] = useState("");
  return (
    <ActionDialog
      label={current ? "Reassign" : "Assign"}
      icon={<UserPlusIcon />}
      title="Assign this task"
      description="Only members of the organization can be assigned. The assignee sees it under My tasks."
      submitLabel="Assign"
      success="Task assigned"
      canSubmit={who !== ""}
      onOpen={() => {
        mint();
        setWho(current ?? "");
      }}
      onSubmit={() => assignTaskAction({ id, assigneeUserId: who, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`assign-${id}`}>Assign to</Label>
        <FieldSelect id={`assign-${id}`} value={who} onChange={setWho} options={people.map((p) => ({ value: p.id, label: p.name }))} placeholder="Choose a person" />
      </div>
    </ActionDialog>
  );
}

function NoteDialog({ id }: { id: string }) {
  const { eventId, mint } = useEventId();
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Add a note"
      icon={<MessageSquarePlusIcon />}
      title="Add a note"
      description="For a call made, a promise heard or a visit tried. Notes stay in the task's history."
      submitLabel="Add note"
      success="Note added"
      canSubmit={note.trim() !== ""}
      onOpen={() => {
        mint();
        setNote("");
      }}
      onSubmit={() => noteTaskAction({ id, note, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`note-${id}`}>Note</Label>
        <Textarea id={`note-${id}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={4} />
      </div>
    </ActionDialog>
  );
}

function CompleteDialog({ id }: { id: string }) {
  const { eventId, mint } = useEventId();
  const [outcome, setOutcome] = useState("");
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Complete"
      icon={<CheckIcon />}
      variant="default"
      title="Complete this task"
      description="Say what came of it. A completed task is final; if the arrears last, the next one is raised after the stage's waiting period."
      submitLabel="Complete task"
      success="Task completed"
      canSubmit={outcome !== ""}
      onOpen={() => {
        mint();
        setOutcome("");
        setNote("");
      }}
      onSubmit={() => completeTaskAction({ id, outcome, note, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`outcome-${id}`}>Outcome</Label>
        <FieldSelect id={`outcome-${id}`} value={outcome} onChange={setOutcome} options={outcomeOptions} placeholder="Choose the outcome" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`complete-note-${id}`}>Note (optional)</Label>
        <Textarea id={`complete-note-${id}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} />
      </div>
    </ActionDialog>
  );
}

function CancelDialog({ id }: { id: string }) {
  const { eventId, mint } = useEventId();
  const [note, setNote] = useState("");
  return (
    <ActionDialog
      label="Cancel task"
      icon={<XIcon />}
      variant="destructive"
      title="Cancel this task"
      description="Use this when the task should not be worked, for example raised in error. A reason is required."
      submitLabel="Cancel task"
      success="Task cancelled"
      canSubmit={note.trim() !== ""}
      onOpen={() => {
        mint();
        setNote("");
      }}
      onSubmit={() => cancelTaskAction({ id, note, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`cancel-${id}`}>Reason</Label>
        <Textarea id={`cancel-${id}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} />
      </div>
    </ActionDialog>
  );
}
