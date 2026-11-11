"use client";

import { KeyRoundIcon, PowerIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { SecretReveal, type Revealed } from "@/components/secret-reveal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatWhen } from "@/lib/dates";
import { SMS_CREDENTIAL_FIELDS } from "@/lib/communications-view";
import { rotateSmsCallbackAction, saveSmsCredentialsAction, setSmsProviderEnabledAction } from "./actions";

export interface SmsProviderView {
  provider: "africastalking" | "fake";
  configured: boolean;
  enabled: boolean;
  version: number;
  masked: Record<string, string>;
  updatedAt: string | null;
}

const reveal = (urls: { label: string; url: string }[]): Revealed => ({
  title: "Callback addresses",
  description: "Give these to the provider. They carry a secret that authenticates the provider's calls, and they are shown only now. Rotating the secret makes the old addresses stop working at once.",
  values: urls.map((u) => ({ label: u.label, value: u.url })),
});

/** One SMS provider (N-02): masked values only; the form always asks for the whole set, because a stored value is never read back. */
export function SmsProviderCard({ view, locale, timeZone }: { view: SmsProviderView; locale: string; timeZone: string }) {
  const router = useRouter();
  const spec = SMS_CREDENTIAL_FIELDS[view.provider];
  const [form, setForm] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [shown, setShown] = useState<Revealed | null>(null);
  const [pending, start] = useTransition();
  const set = (name: string, value: string) => setForm((f) => ({ ...f, [name]: value }));

  const toggle = () =>
    start(async () => {
      const result = await setSmsProviderEnabledAction({ provider: view.provider, enabled: !view.enabled });
      if (result.error) toast.error(result.error);
      else {
        toast.success(view.enabled ? "Provider switched off" : "Provider switched on");
        router.refresh();
      }
    });

  const rotate = () =>
    start(async () => {
      const result = await rotateSmsCallbackAction(view.provider);
      if (result.error !== null) toast.error(result.error);
      else setShown(reveal(result.data.urls));
    });

  return (
    <section aria-labelledby={`sms-${view.provider}`} className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={`sms-${view.provider}`} className="font-semibold">
          {spec.label}
        </h2>
        {!view.configured ? <Badge variant="outline">Not set up</Badge> : view.enabled ? <Badge variant="success">On</Badge> : <Badge variant="warning">Off</Badge>}
        {view.configured && <Badge variant="secondary">Version {view.version}</Badge>}
      </div>
      {view.configured && (
        <>
          <dl className="mt-3 grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
            {Object.entries(view.masked).map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <dt className="text-muted-foreground">{spec.fields.find((f) => f.name === k)?.label ?? k}</dt>
                <dd className="font-mono text-xs">{v}</dd>
              </div>
            ))}
          </dl>
          {view.updatedAt && <p className="mt-2 text-xs text-muted-foreground">Saved {formatWhen(view.updatedAt, locale, timeZone)}</p>}
        </>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <ActionDialog
          label={view.configured ? "Change credentials" : "Set up"}
          icon={<SettingsIcon />}
          title={`${spec.label} credentials`}
          description="Stored encrypted. They are never shown again, so enter the whole set, not only what changed."
          submitLabel="Save credentials"
          success="Credentials saved"
          onOpen={() => {
            setForm({});
            setReason("");
          }}
          onSubmit={async () => {
            const result = await saveSmsCredentialsAction({ provider: view.provider, form, expectedVersion: view.version, reason });
            if (result.error === null && result.data.urls) setShown(reveal(result.data.urls));
            return { error: result.error };
          }}
        >
          {spec.fields.map((f) => (
            <div key={f.name} className="grid gap-1.5">
              {f.kind === "bool" ? (
                <div className="flex items-start gap-3">
                  <Checkbox id={`s-${f.name}`} className="mt-0.5" checked={form[f.name] === "true"} onCheckedChange={(v) => set(f.name, v === true ? "true" : "false")} />
                  <Label htmlFor={`s-${f.name}`} className="font-normal">
                    {f.label}
                  </Label>
                </div>
              ) : (
                <>
                  <Label htmlFor={`s-${f.name}`}>
                    {f.label}
                    {f.optional ? " (optional)" : ""}
                  </Label>
                  <Input id={`s-${f.name}`} type={f.kind === "secret" ? "password" : "text"} inputMode={f.kind === "int" ? "numeric" : "text"} autoComplete="off" value={form[f.name] ?? ""} onChange={(e) => set(f.name, e.target.value)} />
                </>
              )}
              {f.hint && <span className="text-xs text-muted-foreground">{f.hint}</span>}
            </div>
          ))}
          <div className="grid gap-1.5">
            <Label htmlFor="s-reason">Reason (optional)</Label>
            <Input id="s-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </div>
        </ActionDialog>
        {view.configured && (
          <>
            <Button variant="outline" disabled={pending} onClick={toggle}>
              <PowerIcon />
              {view.enabled ? "Switch off" : "Switch on"}
            </Button>
            <Button variant="outline" disabled={pending} onClick={rotate}>
              <RefreshCwIcon />
              Rotate callback secret
            </Button>
          </>
        )}
      </div>
      {!view.configured && (
        <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <KeyRoundIcon className="size-4" /> The callback addresses are shown once when you first save.
        </p>
      )}
      <SecretReveal revealed={shown} onClose={() => (setShown(null), router.refresh())} />
    </section>
  );
}
