"use client";

import { PauseIcon, PencilIcon, PlayIcon, PlusIcon, RefreshCwIcon, SendIcon, Undo2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { SecretReveal, type Revealed } from "@/components/secret-reveal";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createWebhookAction, pauseWebhookAction, redeliverAction, resumeWebhookAction, rotateWebhookSecretAction, testWebhookAction, updateWebhookAction } from "../actions";

export interface EventOption {
  type: string;
  label: string;
}

function EventPicker({ events, chosen, onToggle }: { events: EventOption[]; chosen: string[]; onToggle: (type: string) => void }) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-sm font-medium">Events</legend>
      <div className="grid max-h-48 gap-2 overflow-y-auto rounded-lg border p-3">
        {events.map((e) => (
          <div key={e.type} className="flex items-center gap-3">
            <Checkbox id={`ev-${e.type}`} checked={chosen.includes(e.type)} onCheckedChange={() => onToggle(e.type)} />
            <Label htmlFor={`ev-${e.type}`} className="font-normal">
              {e.label} <span className="font-mono text-xs text-muted-foreground">{e.type}</span>
            </Label>
          </div>
        ))}
      </div>
    </fieldset>
  );
}

const toggleIn = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

export function CreateWebhookDialog({ events }: { events: EventOption[] }) {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [shown, setShown] = useState<Revealed | null>(null);
  return (
    <>
      <ActionDialog
        label="Add an endpoint"
        icon={<PlusIcon />}
        variant="default"
        title="Add a webhook endpoint"
        description="Signed events are sent to this URL as they happen, with retries. The URL must be https and public."
        submitLabel="Add endpoint"
        success="Endpoint added"
        canSubmit={url.trim() !== "" && chosen.length > 0}
        onOpen={() => {
          setUrl("");
          setDescription("");
          setChosen([]);
        }}
        onSubmit={async () => {
          const result = await createWebhookAction({ url, description, eventTypes: chosen });
          if (result.error === null) setShown({ title: "Signing secret", description: "Use it to verify the signature on each delivery.", values: [{ label: "Signing secret", value: result.data.secret }] });
          return { error: result.error };
        }}
      >
        <div className="grid gap-2">
          <Label htmlFor="wh-url">URL</Label>
          <Input id="wh-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hooks/flowless" required />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="wh-desc">Description (optional)</Label>
          <Input id="wh-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
        </div>
        <EventPicker events={events} chosen={chosen} onToggle={(t) => setChosen((c) => toggleIn(c, t))} />
      </ActionDialog>
      <SecretReveal revealed={shown} onClose={() => (setShown(null), router.refresh())} />
    </>
  );
}

export function EditWebhookDialog({ id, url, description, eventTypes, events }: { id: string; url: string; description: string; eventTypes: string[]; events: EventOption[] }) {
  const [u, setU] = useState(url);
  const [d, setD] = useState(description);
  const [chosen, setChosen] = useState(eventTypes);
  return (
    <ActionDialog
      label="Edit"
      icon={<PencilIcon />}
      variant="outline"
      title="Edit the endpoint"
      submitLabel="Save changes"
      success="Endpoint updated"
      canSubmit={u.trim() !== "" && chosen.length > 0}
      onOpen={() => {
        setU(url);
        setD(description);
        setChosen(eventTypes);
      }}
      onSubmit={() => updateWebhookAction({ id, url: u, description: d, eventTypes: chosen })}
    >
      <div className="grid gap-2">
        <Label htmlFor="wh-edit-url">URL</Label>
        <Input id="wh-edit-url" value={u} onChange={(e) => setU(e.target.value)} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="wh-edit-desc">Description</Label>
        <Input id="wh-edit-desc" value={d} onChange={(e) => setD(e.target.value)} maxLength={200} />
      </div>
      <EventPicker events={events} chosen={chosen} onToggle={(t) => setChosen((c) => toggleIn(c, t))} />
    </ActionDialog>
  );
}

/** Pause, resume, send a test and rotate the secret: each is one call and says what happened. */
export function WebhookControls({ id, status }: { id: string; status: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [shown, setShown] = useState<Revealed | null>(null);
  const run = (call: () => Promise<{ error: string | null }>, ok: string) =>
    start(async () => {
      const result = await call();
      if (result.error) toast.error(result.error);
      else {
        toast.success(ok);
        router.refresh();
      }
    });
  return (
    <>
      {status === "active" ? (
        <Button variant="outline" disabled={pending} onClick={() => run(() => pauseWebhookAction(id), "Endpoint paused")}>
          <PauseIcon />
          Pause
        </Button>
      ) : (
        <Button variant="outline" disabled={pending} onClick={() => run(() => resumeWebhookAction(id), "Endpoint resumed")}>
          <PlayIcon />
          Resume
        </Button>
      )}
      <Button variant="outline" disabled={pending} onClick={() => run(() => testWebhookAction(id), "Test queued; see the delivery log in a few seconds")}>
        <SendIcon />
        Send test
      </Button>
      <Button
        variant="outline"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const result = await rotateWebhookSecretAction(id);
            if (result.error !== null) toast.error(result.error);
            else setShown({ title: "New signing secret", description: "The old secret stopped working at once.", values: [{ label: "Signing secret", value: result.data.secret }] });
          })
        }
      >
        <RefreshCwIcon />
        Rotate secret
      </Button>
      <SecretReveal revealed={shown} onClose={() => setShown(null)} />
    </>
  );
}

export function RedeliverButton({ id }: { id: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await redeliverAction(id);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Queued again as a new delivery");
            router.refresh();
          }
        })
      }
    >
      <Undo2Icon />
      Redeliver
    </Button>
  );
}
