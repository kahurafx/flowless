"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { bulkSummary, defaultBulkTitle, staffOptions, stillEligible, toggleId } from "@/lib/bulk-view";
import { instantFromWallTime } from "@/lib/dates";
import { createBulkJob, previewBulk } from "../actions";

interface Props {
  kinds: { key: string; label: string; hint: string }[];
  people: { id: string; name: string }[];
  dmas: { id: string; name: string; code: string }[];
  timeZone: string;
}

export function BulkJobForm({ kinds, people, dmas, timeZone }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // The id is minted once, so a retried submit cannot raise the job twice.
  const [id] = useState(() => crypto.randomUUID());
  const [kindKey, setKindKey] = useState(kinds[0]?.key ?? "");
  const [areaId, setAreaId] = useState("");
  const [typedTitle, setTypedTitle] = useState<string | null>(null);
  const [description, setDescription] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [eligible, setEligible] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const kind = kinds.find((k) => k.key === kindKey);
  const dma = dmas.find((d) => d.id === areaId);

  // Who covers the DMA is the server's answer, asked again whenever the DMA or kind changes.
  useEffect(() => {
    if (!areaId || !kindKey) return;
    let current = true;
    previewBulk({ kind: kindKey, areaId, assigneeIds: [] }).then((r) => {
      if (!current) return;
      if (r.error !== null) {
        setEligible(null);
        setProblem(r.error);
        return;
      }
      setProblem(null);
      setEligible(r.data.eligibleUserIds);
      setChosen((c) => stillEligible(c, r.data.eligibleUserIds));
    });
    return () => {
      current = false;
    };
  }, [areaId, kindKey]);

  const title = typedTitle ?? (kind ? defaultBulkTitle(kind.label, dma?.name ?? null) : "");
  const staff = staffOptions(eligible ?? [], people);
  const summary = bulkSummary(chosen.length);

  const submit = () =>
    startTransition(async () => {
      const result = await createBulkJob({ id, kind: kindKey, areaId, title, description, ...(dueAt ? { dueAt: instantFromWallTime(dueAt, timeZone)?.toISOString() ?? "" } : {}), assigneeIds: chosen });
      if (result.error !== null) toast.error(result.error);
      else {
        toast.success("Bulk job raised");
        router.push(`/work-orders/${result.data}`);
      }
    });

  return (
    <form
      className="grid max-w-2xl gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="bulk-kind">What to capture</Label>
        <FieldSelect id="bulk-kind" value={kindKey} onChange={setKindKey} options={kinds.map((k) => ({ value: k.key, label: k.label }))} placeholder="Choose a kind" />
        {kind && <p className="text-xs text-muted-foreground">{kind.hint}</p>}
      </div>
      <div className="grid gap-2">
        <Label htmlFor="bulk-area">DMA</Label>
        <FieldSelect id="bulk-area" value={areaId} onChange={setAreaId} options={dmas.map((d) => ({ value: d.id, label: `${d.name} (${d.code})` }))} placeholder="Choose a DMA" />
        {dmas.length === 0 && <p className="text-xs text-muted-foreground">There are no DMAs yet. Add one under the hierarchy first.</p>}
        {problem && <p className="text-xs text-destructive">{problem}</p>}
      </div>
      <fieldset className="grid gap-2" disabled={eligible === null}>
        <legend className="text-sm font-medium">Field staff</legend>
        {eligible === null ? (
          <p className="text-xs text-muted-foreground">Choose a DMA to see who covers it.</p>
        ) : staff.length === 0 ? (
          <p className="text-xs text-muted-foreground">Nobody who carries out jobs covers this DMA. You can still raise the job and give the part out later.</p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {staff.map((s) => (
              <li key={s.id} className="flex items-center gap-2">
                <Checkbox id={`staff-${s.id}`} checked={chosen.includes(s.id)} onCheckedChange={() => setChosen((c) => toggleId(c, s.id))} />
                <Label htmlFor={`staff-${s.id}`}>{s.name}</Label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <div className="grid gap-2">
        <Label htmlFor="bulk-title">Title</Label>
        <Input
          id="bulk-title"
          value={title}
          onChange={(e) => setTypedTitle(e.target.value)}
          maxLength={200}
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="bulk-description">Details</Label>
        <Textarea id="bulk-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={4000} />
      </div>
      <div className="grid gap-2 sm:max-w-xs">
        <Label htmlFor="bulk-due">Due (optional)</Label>
        <Input id="bulk-due" type="datetime-local" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
        <p className="text-xs text-muted-foreground">Left empty, the kind&apos;s SLA sets it, or 7 days.</p>
      </div>
      {areaId && (
        <p className="text-sm" aria-live="polite">
          {summary.text}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !areaId || !kindKey || !title.trim() || problem !== null}>
          Raise bulk job
        </Button>
        <Button type="button" variant="ghost" onClick={() => router.back()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
