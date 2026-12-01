"use client";

import { HistoryIcon, PencilIcon, SproutIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { segmentsText } from "@/lib/communications-view";
import { formatWhen } from "@/lib/dates";
import { loadVersionsAction, previewTemplateAction, saveTemplateAction, seedTemplatesAction } from "../actions";

export interface TemplateView {
  key: string;
  label: string;
  language: string;
  channel: string;
  placeholders: string[];
  templateId: string | null;
  version: number;
  body: string;
  active: boolean;
  saved: boolean;
}

interface PreviewState {
  text: string | null;
  missing: string[];
  problems: string[];
  characters: number;
  segments: number;
  encoding: "gsm7" | "ucs2";
}

/** N-07: creates the default templates (English and Swahili) that are not saved yet. Existing ones are left alone. */
export function SeedDefaultsButton({ missing }: { missing: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await seedTemplatesAction();
          if (result.error !== null) return void toast.error(result.error);
          toast.success(`${result.data.created} default template${result.data.created === 1 ? "" : "s"} created`);
          router.refresh();
        })
      }
    >
      <SproutIcon />
      Create the {missing} missing default{missing === 1 ? "" : "s"}
    </Button>
  );
}

/** One template in one language: its body, a preview with sample data, a new version on save and the version history. */
export function TemplateCard({ view, canEdit, locale, timeZone }: { view: TemplateView; canEdit: boolean; locale: string; timeZone: string }) {
  return (
    <section aria-label={`${view.label}, ${view.language}`} className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{view.label}</h2>
        <Badge variant="secondary">{view.language.toUpperCase()}</Badge>
        {view.saved ? <Badge variant="outline">Version {view.version}</Badge> : <Badge variant="warning">Not saved yet: the default is used</Badge>}
        {view.saved && !view.active && <Badge variant="destructive">Switched off</Badge>}
      </div>
      <p className="mt-3 whitespace-pre-wrap rounded-lg bg-muted p-3 text-sm">{view.body}</p>
      {view.placeholders.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Fields: {view.placeholders.map((p) => `{{${p}}}`).join(" ")}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {canEdit && <EditDialog view={view} />}
        {view.templateId && <VersionsDialog templateId={view.templateId} label={`${view.label} (${view.language})`} locale={locale} timeZone={timeZone} />}
      </div>
    </section>
  );
}

function EditDialog({ view }: { view: TemplateView }) {
  const [body, setBody] = useState(view.body);
  const [active, setActive] = useState(view.active);
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<PreviewState | null>(null);

  // Preview as you type, a moment after the last key.
  useEffect(() => {
    const timer = setTimeout(async () => {
      const result = await previewTemplateAction({ key: view.key, body });
      if (result.error === null) setPreview(result.data);
    }, 350);
    return () => clearTimeout(timer);
  }, [body, view.key]);

  return (
    <ActionDialog
      label={view.saved ? "Edit" : "Save"}
      icon={<PencilIcon />}
      title={`${view.label}, ${view.language.toUpperCase()}`}
      description="Saving writes a new version. The preview uses sample data."
      submitLabel="Save new version"
      success="Template saved"
      canSubmit={body.trim() !== "" && (preview?.problems.length ?? 0) === 0}
      onOpen={() => {
        setBody(view.body);
        setActive(view.active);
        setNote("");
      }}
      onSubmit={() => saveTemplateAction({ key: view.key, language: view.language, channel: view.channel, body, active, expectedVersion: view.version, note })}
    >
      <div className="grid gap-2">
        <Label htmlFor="tpl-body">Message</Label>
        <Textarea id="tpl-body" value={body} onChange={(e) => setBody(e.target.value)} rows={5} maxLength={1000} />
        {view.placeholders.length > 0 && <p className="text-xs text-muted-foreground">Fields: {view.placeholders.map((p) => `{{${p}}}`).join(" ")}</p>}
      </div>
      {preview && (
        <div className="grid gap-1 rounded-lg bg-muted p-3 text-sm" aria-live="polite">
          <p className="label-caps text-muted-foreground">Preview</p>
          {preview.text !== null ? <p className="whitespace-pre-wrap">{preview.text}</p> : <p className="text-muted-foreground">Cannot be shown yet.</p>}
          <p className="text-xs text-muted-foreground">{segmentsText(preview)}</p>
          {preview.missing.length > 0 && <p className="text-xs text-destructive">No value for: {preview.missing.join(", ")}</p>}
          {preview.problems.map((p) => (
            <p key={p} className="text-xs text-destructive">
              {p}
            </p>
          ))}
        </div>
      )}
      <div className="flex items-center gap-3">
        <Checkbox id="tpl-active" checked={active} onCheckedChange={(v) => setActive(v === true)} />
        <Label htmlFor="tpl-active" className="font-normal">
          In use (switched off, this template is treated as missing)
        </Label>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="tpl-note">Note (optional)</Label>
        <Input id="tpl-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      </div>
    </ActionDialog>
  );
}

interface VersionRow {
  id: string;
  version: number;
  body: string;
  note: string;
  active: boolean;
  at: string;
  by: string | null;
}

function VersionsDialog({ templateId, label, locale, timeZone }: { templateId: string; label: string; locale: string; timeZone: string }) {
  const [rows, setRows] = useState<VersionRow[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog
      onOpenChange={async (open) => {
        if (!open) return;
        setRows(null);
        const result = await loadVersionsAction(templateId);
        if (result.error !== null) setProblem(result.error);
        else setRows(result.data);
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        <HistoryIcon />
        Versions
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>Every saved version, newest first. Earlier versions are kept and never changed.</DialogDescription>
        </DialogHeader>
        {problem && <p className="text-sm text-destructive">{problem}</p>}
        {!rows && !problem && <p className="text-sm text-muted-foreground">Loading</p>}
        <ol className="grid max-h-96 gap-3 overflow-y-auto">
          {rows?.map((v) => (
            <li key={v.id} className="rounded-lg border p-3 text-sm">
              <p className="text-xs text-muted-foreground">
                Version {v.version}, {formatWhen(v.at, locale, timeZone)}
                {v.by ? ` by ${v.by}` : ""}
                {v.active ? "" : ", switched off"}
              </p>
              <p className="mt-1 whitespace-pre-wrap">{v.body}</p>
              {v.note && <p className="mt-1 text-xs text-muted-foreground">{v.note}</p>}
            </li>
          ))}
        </ol>
      </DialogContent>
    </Dialog>
  );
}
