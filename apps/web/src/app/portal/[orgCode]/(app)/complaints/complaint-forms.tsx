"use client";

import { useActionState, useState } from "react";
import { useAttemptKey } from "@/components/portal/attempt-key";
import { PhotoPicker } from "@/components/portal/photo-picker";
import { Button, FormAlert, SelectField, TextAreaField } from "@/components/portal/ui";
import type { Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { addNoteAction, createComplaintAction } from "./actions";
import { COMPLAINT_START } from "./complaint-state";

export function NewComplaintForm({ orgCode, lang, categories, accounts }: { orgCode: string; lang: Lang; categories: { key: string; label: string }[]; accounts: { id: string; number: string }[] }) {
  const [state, action, pending] = useActionState(createComplaintAction, COMPLAINT_START);
  const stamp = useAttemptKey("complaintId");
  const [busy, setBusy] = useState(false);
  return (
    <form action={action} className="flex flex-col gap-4" noValidate onSubmit={(event) => stamp(event.currentTarget, state.newKey)}>
      <input type="hidden" name="orgCode" value={orgCode} />
      <input type="hidden" name="complaintId" defaultValue="" />
      <FormAlert>{state.error}</FormAlert>
      <SelectField id="category" name="category" label={t(lang, "complaints.category")} error={state.fields.category} defaultValue={state.values.category} required>
        <option value="">-</option>
        {categories.map((c) => (
          <option key={c.key} value={c.key}>
            {c.label}
          </option>
        ))}
      </SelectField>
      {accounts.length > 0 ? (
        <SelectField id="account" name="account" label={t(lang, "complaints.account")} optionalText={t(lang, "app.optional")} defaultValue={state.values.account}>
          <option value="">{t(lang, "complaints.accountAny")}</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.number}
            </option>
          ))}
        </SelectField>
      ) : null}
      <TextAreaField id="body" name="body" label={t(lang, "complaints.body")} error={state.fields.body} maxLength={2000} required defaultValue={state.values.body} />
      <PhotoPicker lang={lang} name="photoFileIds" label={t(lang, "complaints.photos", { max: 5 })} max={5} onBusyChange={setBusy} />
      {busy ? <p className="text-sm text-muted-foreground">{t(lang, "upload.wait")}</p> : null}
      <Button type="submit" disabled={pending || busy}>
        {t(lang, "complaints.submit")}
      </Button>
    </form>
  );
}

export function NoteForm({ orgCode, lang, complaintId, resolved }: { orgCode: string; lang: Lang; complaintId: string; resolved: boolean }) {
  const [state, action, pending] = useActionState(addNoteAction, COMPLAINT_START);
  const [busy, setBusy] = useState(false);
  return (
    <form action={action} className="flex flex-col gap-4" noValidate key={state.sent ? "sent" : "form"}>
      <input type="hidden" name="orgCode" value={orgCode} />
      <input type="hidden" name="complaintId" value={complaintId} />
      <FormAlert>{state.error}</FormAlert>
      {state.sent ? <FormAlert tone="success">{t(lang, "complaints.noteSent")}</FormAlert> : null}
      <TextAreaField id="note" name="body" label={t(lang, "complaints.note")} hint={resolved ? t(lang, "complaints.reopenHint") : undefined} error={state.fields.body} maxLength={2000} required defaultValue={state.values.body} />
      <PhotoPicker lang={lang} name="photoFileIds" label={t(lang, "complaints.photos", { max: 5 })} max={5} onBusyChange={setBusy} />
      <Button type="submit" disabled={pending || busy}>
        {t(lang, "app.send")}
      </Button>
    </form>
  );
}
