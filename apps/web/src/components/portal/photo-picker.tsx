"use client";

import { useEffect, useRef, useState } from "react";
import { announcePhotoAction, confirmPhotoAction } from "@/app/portal/[orgCode]/(app)/upload-actions";
import type { Lang } from "@/lib/portal/format";
import { t, type Key } from "@/lib/portal/i18n";
import { isUploadable, photoProblem } from "@/lib/portal/upload";
import { Button } from "./ui";

type Item = { key: string; id: string; name: string; file: File; status: "uploading" | "done" | "error"; percent: number; error: Key | null };

function put(url: string, headers: Record<string, string>, file: File, onProgress: (percent: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    if (!("content-type" in Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])))) request.setRequestHeader("Content-Type", file.type);
    request.upload.onprogress = (event) => event.lengthComputable && onProgress(Math.round((event.loaded / event.total) * 100));
    request.onload = () => resolve(request.status >= 200 && request.status < 300);
    request.onerror = () => resolve(false);
    request.onabort = () => resolve(false);
    request.send(file);
  });
}

/**
 * Photos for a form: choose or take one, it uploads straight to storage with progress, and the ids of the finished
 * uploads travel in hidden inputs named `name`. A failed upload keeps its file and offers a retry with the same id
 * (the API replays it), and `onBusyChange` lets the form hold its submit button until the uploads end. A form that
 * cannot be sent without a photo passes `required` (so a failed upload says what that means) and learns how many are
 * ready from `onDoneChange`.
 */
export function PhotoPicker({ lang, name, label, hint, max = 1, required = false, onBusyChange, onDoneChange, error }: { lang: Lang; name: string; label: string; hint?: string; max?: number; required?: boolean; onBusyChange?: (busy: boolean) => void; onDoneChange?: (count: number) => void; error?: string | undefined }) {
  const [items, setItems] = useState<Item[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const busy = items.some((i) => i.status === "uploading");
  const patch = (key: string, change: Partial<Item>) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)));

  const ready = items.filter((i) => i.status === "done").length;
  const unavailable: Key = required ? "upload.unavailableRequired" : "upload.unavailable";

  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  useEffect(() => onDoneChange?.(ready), [ready, onDoneChange]);

  async function send(item: Item) {
    patch(item.key, { status: "uploading", percent: 0, error: null });
    const announced = await announcePhotoAction({ id: item.id, fileName: item.name, mimeType: item.file.type, sizeBytes: item.file.size });
    if (!announced.ok) return patch(item.key, { status: "error", error: announced.reason === "invalid" ? "upload.notPhoto" : unavailable });
    if (announced.url !== null) {
      if (!isUploadable(announced.url)) return patch(item.key, { status: "error", error: unavailable });
      const sent = await put(announced.url, announced.headers, item.file, (percent) => patch(item.key, { percent }));
      if (!sent) return patch(item.key, { status: "error", error: "upload.failed" });
    }
    const confirmed = await confirmPhotoAction(item.id);
    patch(item.key, confirmed.ok ? { status: "done", percent: 100 } : { status: "error", error: "upload.failed" });
  }

  function choose(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    const problem = photoProblem(file);
    const item: Item = { key: crypto.randomUUID(), id: crypto.randomUUID(), name: file.name, file, status: "uploading", percent: 0, error: problem };
    if (problem) {
      setItems((all) => [...all.slice(0, max - 1), { ...item, status: "error" }]);
    } else {
      // A single-photo field replaces its photo; a multi-photo field adds until `max`.
      setItems((all) => (max === 1 ? [item] : [...all, item].slice(0, max)));
      void send(item);
    }
    if (input.current) input.current.value = "";
  }

  const done = items.filter((i) => i.status === "done");
  const full = items.length >= max && max > 1;
  return (
    <div className="flex flex-col gap-2">
      <p id={`${name}-label`} className="text-base font-medium">
        {label}
      </p>
      {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
      {done.map((i) => (
        <input key={i.key} type="hidden" name={name} value={i.id} />
      ))}
      <ul className="flex flex-col gap-2" aria-labelledby={`${name}-label`}>
        {items.map((item) => (
          <li key={item.key} className="rounded-lg border bg-card p-3">
            <p className="truncate text-base">{item.name}</p>
            {item.status === "uploading" ? (
              <div className="mt-1">
                <progress className="h-2 w-full" max={100} value={item.percent} aria-label={t(lang, "upload.progress")} />
                <p role="status" className="text-sm text-muted-foreground">
                  {t(lang, "upload.uploading", { percent: item.percent })}
                </p>
              </div>
            ) : null}
            {item.status === "done" ? <p className="text-sm font-medium text-success">{t(lang, "upload.done")}</p> : null}
            {item.status === "error" ? (
              <p role="alert" className="mt-1 text-sm font-medium text-destructive">
                {item.error ? t(lang, item.error) : t(lang, "upload.failed")}
              </p>
            ) : null}
            <div className="mt-1 flex flex-wrap gap-2">
              {item.status === "error" && item.error !== "upload.notPhoto" && item.error !== "upload.tooBig" ? (
                <Button type="button" variant="secondary" onClick={() => void send(item)}>
                  {t(lang, "upload.retry")}
                </Button>
              ) : null}
              <Button type="button" variant="quiet" onClick={() => setItems((all) => all.filter((i) => i.key !== item.key))}>
                {t(lang, "upload.remove")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {!full ? (
        <>
          <input ref={input} id={`${name}-file`} type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" className="peer sr-only" aria-describedby={error ? `${name}-error` : undefined} onChange={(event) => choose(event.target.files)} />
          <label htmlFor={`${name}-file`} className={`inline-flex min-h-11 cursor-pointer items-center justify-center self-start rounded-lg border border-input bg-card px-4 py-2 text-base font-medium hover:bg-muted peer-focus-visible:ring-3 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2`}>
            {items.length > 0 && max === 1 ? t(lang, "upload.change") : t(lang, "upload.choose")}
          </label>
        </>
      ) : null}
      {error ? (
        <p id={`${name}-error`} role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
