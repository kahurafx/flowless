"use client";

import { TriangleAlertIcon } from "lucide-react";
import Link from "next/link";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { noticesOutcome, noticesToForm, type NoticesForm } from "@/lib/work-order-notices";
import { SettingShell, type SettingMeta } from "../accounts/setting-shell";
import { useDraft, type FormFrame } from "../accounts/use-draft";

function Choice({ id, label, hint, checked, onChange }: { id: string; label: string; hint: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-start gap-3">
      <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={(v) => onChange(v === true)} aria-describedby={`${id}-hint`} />
      <div className="grid gap-0.5">
        <Label htmlFor={id}>{label}</Label>
        <span id={`${id}-hint`} className="max-w-prose text-xs text-muted-foreground">
          {hint}
        </span>
      </div>
    </div>
  );
}

/** W-02, K-07, N-07: how a person is told a job is theirs, saved as a new version (K-10). */
export function NoticesSettingForm({ meta, value, frame, communicationsLicensed }: { meta: SettingMeta; value: unknown; frame: FormFrame; communicationsLicensed: boolean }) {
  const draft = useDraft<NoticesForm>(noticesToForm(value));
  const form = draft.value;
  return (
    <SettingShell
      title="Job assignment notices"
      description="How a person is told that a job has been given to them. Nobody is told about a job they give themselves, or about a job given to a crew with no person named."
      meta={meta}
      dirty={draft.dirty}
      build={() => ({ ok: true, value: form })}
      onDiscard={draft.reset}
      {...frame}
    >
      <div className="grid gap-4">
        <Choice
          id="notice-in-app"
          label="In-app notice"
          hint="Shown under the bell in the web app, with a link to the job."
          checked={form.inApp}
          onChange={(inApp) => draft.set({ ...form, inApp })}
        />
        <Choice
          id="notice-sms"
          label="SMS"
          hint="Sent to the person's own phone number. Needs Communications and is paid from the SMS wallet: one message per job assigned, so a daily bulk meter reading job is one SMS per meter per day. Each person needs a saved number; a message that cannot be sent is listed under Exceptions."
          checked={form.sms}
          onChange={(sms) => draft.set({ ...form, sms })}
        />
        {form.sms && !communicationsLicensed && (
          <p role="alert" className="flex max-w-prose items-start gap-2 text-sm text-warning">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>Communications is not licensed here, so no SMS can be sent. Jobs are still assigned, and an exception records that the SMS did not go.</span>
          </p>
        )}
        <p role="status" className="rounded-lg bg-muted p-3 text-sm">
          {noticesOutcome(form)}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">
          People save their own number under{" "}
          <Link href="/profile" className="text-primary hover:underline">
            Your profile
          </Link>
          ; it can also be saved for them under Team and permissions.
          {communicationsLicensed && (
            <>
              {" "}
              The SMS wording is the “Job assigned” template under{" "}
              <Link href="/communications/templates" className="text-primary hover:underline">
                Message templates
              </Link>
              .
            </>
          )}
        </p>
      </div>
    </SettingShell>
  );
}
