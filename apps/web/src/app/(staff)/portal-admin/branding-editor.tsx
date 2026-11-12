"use client";

import { AlertTriangleIcon, CheckCircle2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { HEX_COLOUR, brandingFromForm, brandingToForm, contrastChecks, ratioText, type BrandingForm } from "@/lib/portal-view";
import { saveBrandingAction } from "./actions";

type Stored = Parameters<typeof brandingToForm>[0];

function ColourField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${label} picker`}
          value={HEX_COLOUR.test(value) ? value : "#0a6ebd"}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-12 cursor-pointer rounded-md border bg-transparent p-0.5"
        />
        <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder="#0a6ebd" className="w-32 font-mono" maxLength={7} />
        {value !== "" && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange("")}>
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}

/** U-01: what the login page shows. A colour with weak contrast is warned about, never refused. */
export function BrandingEditor({ branding, canEdit }: { branding: Stored; canEdit: boolean }) {
  const router = useRouter();
  const initial = brandingToForm(branding);
  const [form, setForm] = useState<BrandingForm>(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (patch: Partial<BrandingForm>) => setForm((f) => ({ ...f, ...patch }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const checks = contrastChecks(form);
  const built = brandingFromForm(form);
  const previewPrimary = HEX_COLOUR.test(form.primaryColor.trim()) ? form.primaryColor.trim() : "#1f2937";

  return (
    <form
      className="grid gap-4 rounded-xl border bg-card p-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const result = await saveBrandingAction(form);
          if (result.error) setError(result.error);
          else {
            setError(null);
            toast.success("Branding saved");
            router.refresh();
          }
        });
      }}
    >
      <h2 className="text-lg font-semibold">Branding</h2>
      <p className="text-sm text-muted-foreground">What customers see on the sign-in page. Everything here is public, so keep it to what you would print on a bill.</p>
      <fieldset disabled={!canEdit || pending} className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor="b-name">Display name</Label>
          <Input id="b-name" value={form.displayName} onChange={(e) => set({ displayName: e.target.value })} maxLength={80} />
        </div>
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor="b-logo">Logo address (https)</Label>
          <Input id="b-logo" value={form.logoUrl} onChange={(e) => set({ logoUrl: e.target.value })} placeholder="https://example.org/logo.png" inputMode="url" />
        </div>
        <ColourField id="b-primary" label="Main colour" value={form.primaryColor} onChange={(v) => set({ primaryColor: v })} />
        <ColourField id="b-accent" label="Accent colour" value={form.accentColor} onChange={(v) => set({ accentColor: v })} />
        <div className="grid gap-1.5">
          <Label htmlFor="b-phone">Support phone</Label>
          <Input id="b-phone" value={form.supportPhone} onChange={(e) => set({ supportPhone: e.target.value })} inputMode="tel" maxLength={32} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="b-email">Support email</Label>
          <Input id="b-email" value={form.supportEmail} onChange={(e) => set({ supportEmail: e.target.value })} inputMode="email" maxLength={120} />
        </div>
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor="b-terms">Terms of use (shown on the sign-in page)</Label>
          <Textarea id="b-terms" value={form.termsText} onChange={(e) => set({ termsText: e.target.value })} rows={5} maxLength={10_000} />
        </div>
      </fieldset>

      {checks.length > 0 && (
        <ul aria-label="Colour contrast" className="grid gap-1 text-sm">
          {checks.map((c) => (
            <li key={c.label} className={c.ok ? "flex items-center gap-2 text-muted-foreground" : "flex items-start gap-2 rounded-lg bg-warning/12 p-2 text-warning"}>
              {c.ok ? <CheckCircle2Icon className="size-4 shrink-0" /> : <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />}
              <span className={c.ok ? undefined : "text-foreground"}>
                {c.label}: contrast {ratioText(c.ratio)} {c.ok ? "(readable)" : "is below 4.5:1, so text may be hard to read. You can still save it."}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-2" aria-label="Preview">
        <p className="label-caps text-muted-foreground">Preview</p>
        <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-white p-4 text-black">
          {/* eslint-disable-next-line @next/next/no-img-element -- an address typed in the form, not a known host */}
          {form.logoUrl.startsWith("https://") && <img src={form.logoUrl} alt="" className="h-10 w-auto" />}
          <span className="text-lg font-semibold">{form.displayName || "Display name"}</span>
          <span className="rounded-md px-3 py-1.5 text-sm font-medium text-white" style={{ backgroundColor: previewPrimary }}>
            Send me a code
          </span>
          <span className="text-sm underline" style={{ color: HEX_COLOUR.test(form.accentColor.trim()) ? form.accentColor.trim() : previewPrimary }}>
            I have a claim code
          </span>
        </div>
      </div>

      {!built.ok && dirty && (
        <p role="status" className="text-sm text-destructive">
          {built.problems.join(". ")}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {canEdit && (
        <div className="flex gap-2">
          <Button type="submit" disabled={pending || !dirty || !built.ok}>
            Save branding
          </Button>
          {dirty && (
            <Button type="button" variant="ghost" onClick={() => setForm(initial)}>
              Discard changes
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
