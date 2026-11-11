"use client";

import { KeyRoundIcon, PowerIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { SecretReveal, type Revealed } from "@/components/secret-reveal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatWhen } from "@/lib/dates";
import { CREDENTIAL_FIELDS } from "@/lib/payments-view";
import { rotateCallbackAction, saveCredentialsAction, setProviderEnabledAction } from "./actions";

export interface ProviderView {
  provider: "mpesa" | "bank" | "card";
  configured: boolean;
  enabled: boolean;
  version: number;
  masked: Record<string, string>;
  updatedAt: string | null;
  updatedBy: string | null;
}

const reveal = (urls: { label: string; url: string }[]): Revealed => ({
  title: "Callback URLs",
  description: "Give these to the provider. They carry a secret that authenticates the provider's calls. Rotating it makes the old URLs stop working at once.",
  values: urls.map((u) => ({ label: u.label, value: u.url })),
});

/** One provider (P-11): masked values only; the form always asks for the whole set, because a stored value is never read back. */
export function ProviderCard({ view, locale, timeZone }: { view: ProviderView; locale: string; timeZone: string }) {
  const router = useRouter();
  const spec = CREDENTIAL_FIELDS[view.provider];
  const [form, setForm] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [shown, setShown] = useState<Revealed | null>(null);
  const [pending, start] = useTransition();
  const set = (name: string, value: string) => setForm((f) => ({ ...f, [name]: value }));

  const toggle = () =>
    start(async () => {
      const result = await setProviderEnabledAction({ provider: view.provider, enabled: !view.enabled });
      if (result.error) toast.error(result.error);
      else {
        toast.success(view.enabled ? "Provider switched off" : "Provider switched on");
        router.refresh();
      }
    });

  const rotate = () =>
    start(async () => {
      const result = await rotateCallbackAction(view.provider);
      if (result.error !== null) toast.error(result.error);
      else setShown(reveal(result.data.urls));
    });

  return (
    <section aria-labelledby={`prov-${view.provider}`} className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={`prov-${view.provider}`} className="font-semibold">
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
          {view.updatedAt && (
            <p className="mt-2 text-xs text-muted-foreground">
              Saved {formatWhen(view.updatedAt, locale, timeZone)}
              {view.updatedBy ? ` by ${view.updatedBy}` : ""}
            </p>
          )}
        </>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <ActionDialog
          label={view.configured ? "Change credentials" : "Set up"}
          icon={<SettingsIcon />}
          variant="outline"
          title={`${spec.label} credentials`}
          description="Stored encrypted. They are never shown again, so enter the whole set, not only what changed."
          submitLabel="Save credentials"
          success="Credentials saved"
          onOpen={() => {
            setForm({});
            setReason("");
          }}
          onSubmit={async () => {
            const result = await saveCredentialsAction({ provider: view.provider, form, expectedVersion: view.version, reason });
            if (result.error === null && result.data.urls) setShown(reveal(result.data.urls));
            return { error: result.error };
          }}
        >
          {spec.fields.map((f) => (
            <div key={f.name} className="grid gap-1.5">
              {f.kind === "bool" ? (
                <div className="flex items-start gap-3">
                  <Checkbox id={`c-${f.name}`} className="mt-0.5" checked={form[f.name] === "true"} onCheckedChange={(v) => set(f.name, v === true ? "true" : "false")} />
                  <Label htmlFor={`c-${f.name}`} className="font-normal">
                    {f.label}
                  </Label>
                </div>
              ) : (
                <>
                  <Label htmlFor={`c-${f.name}`}>
                    {f.label}
                    {f.optional ? " (optional)" : ""}
                  </Label>
                  {f.kind === "select" ? (
                    <FieldSelect id={`c-${f.name}`} value={form[f.name] ?? ""} onChange={(v) => set(f.name, v)} options={f.options ?? []} placeholder="Choose" />
                  ) : (
                    <Input id={`c-${f.name}`} type={f.kind === "secret" ? "password" : "text"} autoComplete="off" value={form[f.name] ?? ""} onChange={(e) => set(f.name, e.target.value)} />
                  )}
                </>
              )}
              {f.hint && <span className="text-xs text-muted-foreground">{f.hint}</span>}
            </div>
          ))}
          <div className="grid gap-1.5">
            <Label htmlFor="c-reason">Reason (optional)</Label>
            <Input id="c-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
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
              Rotate callback URL
            </Button>
          </>
        )}
      </div>
      {!view.configured && (
        <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <KeyRoundIcon className="size-4" /> The callback URL is shown once when you first save.
        </p>
      )}
      <SecretReveal revealed={shown} onClose={() => (setShown(null), router.refresh())} />
    </section>
  );
}
