"use client";

import { parseDialValue } from "@flowless/shared-types";
import Link from "next/link";
import { useActionState, useState } from "react";
import { useAttemptKey } from "@/components/portal/attempt-key";
import { PhotoPicker } from "@/components/portal/photo-picker";
import { Button, FormAlert, SelectField, StatusPill, TextField } from "@/components/portal/ui";
import { digitsOnly, type Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { portalPath } from "@/lib/portal/paths";
import { photoNeeded } from "@/lib/portal/upload";
import { READING_STATUS } from "@/lib/portal/view";
import { submitReadingAction } from "./actions";
import { READING_START } from "./reading-state";

export interface MeterOption {
  meterId: string;
  accountNumber: string;
  dialDigits: number;
  /** The organization's rule (M-04): the form asks for a dial photo. */
  photoRequired: boolean;
}

export function ReadingForm({ orgCode, lang, meters, initialMeter, billId }: { orgCode: string; lang: Lang; meters: MeterOption[]; initialMeter: string; billId?: string }) {
  const [state, action, pending] = useActionState(submitReadingAction, READING_START);
  const stamp = useAttemptKey("readingId");
  const [busy, setBusy] = useState(false);
  const [meter, setMeter] = useState(state.values.meter || initialMeter);
  const [value, setValue] = useState(state.values.value);
  const [touched, setTouched] = useState(false);
  const [photos, setPhotos] = useState(0);
  const [submitted, setSubmitted] = useState(false);

  const chosen = meters.find((m) => m.meterId === meter);
  // The rule is the organization's, so any row answers before a meter is picked.
  const required = photoNeeded(Boolean(billId), chosen ?? meters[0]);
  const photoError = photos > 0 ? undefined : required && submitted ? t(lang, "readings.photoRequired") : state.fields.photo;
  // The same width rule the server applies, shown as you type (after the first blur or submit).
  const check = chosen && touched ? parseDialValue(digitsOnly(value), chosen.dialDigits) : null;
  const localError = check && !check.ok ? (value.trim() === "" ? t(lang, "readings.empty.value") : /^\d+$/.test(digitsOnly(value)) ? t(lang, "readings.tooLong") : t(lang, "readings.digitsOnly")) : undefined;

  if (state.sent) {
    const status = READING_STATUS[state.sent.status];
    return (
      <div className="flex flex-col gap-3">
        <FormAlert tone="success">{billId ? t(lang, "dispute.sent") : t(lang, "readings.sent")}</FormAlert>
        {status ? <StatusPill tone={status.tone}>{t(lang, status.key)}</StatusPill> : null}
        {state.sent.reference ? <p className="text-base">{t(lang, billId ? "dispute.reference" : "readings.reference", { reference: state.sent.reference })}</p> : null}
        {state.sent.outsideWindow ? <FormAlert tone="info">{t(lang, "dispute.windowPast")}</FormAlert> : null}
        <Link href={portalPath(orgCode, "/readings")} className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4">
          {t(lang, "readings.mine")}
        </Link>
      </div>
    );
  }

  return (
    <form
      action={action}
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        setTouched(true);
        setSubmitted(true);
        if (required && photos === 0) {
          // Stops the action: nothing is sent until the photo is up.
          event.preventDefault();
          event.currentTarget.querySelector<HTMLInputElement>("input[type=file]")?.focus();
          return;
        }
        stamp(event.currentTarget, state.newKey);
      }}
    >
      <input type="hidden" name="orgCode" value={orgCode} />
      <input type="hidden" name="readingId" defaultValue="" />
      {billId ? <input type="hidden" name="billId" value={billId} /> : null}
      <FormAlert>{state.error}</FormAlert>
      {meters.length === 1 ? (
        <>
          <input type="hidden" name="meter" value={meters[0]!.meterId} />
          <p className="text-base">
            <span className="text-muted-foreground">{t(lang, "readings.account")}: </span>
            <span className="font-medium">{meters[0]!.accountNumber}</span>
          </p>
        </>
      ) : (
        <SelectField id="meter" name="meter" label={t(lang, "readings.meter")} error={state.fields.meter} value={meter} onChange={(event) => setMeter(event.target.value)} required>
          <option value="">{t(lang, "readings.pickMeter")}</option>
          {meters.map((m) => (
            <option key={m.meterId} value={m.meterId}>
              {m.accountNumber}
            </option>
          ))}
        </SelectField>
      )}
      <TextField
        id="value"
        name="value"
        label={t(lang, billId ? "dispute.value" : "readings.value")}
        hint={t(lang, "readings.valueHint")}
        error={state.fields.value ?? localError}
        inputMode="numeric"
        autoComplete="off"
        pattern="[0-9]*"
        required
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => setTouched(true)}
        maxLength={chosen ? chosen.dialDigits + 2 : 12}
      />
      <PhotoPicker
        lang={lang}
        name="photoFileId"
        label={t(lang, billId ? "dispute.photo" : "readings.photo")}
        hint={t(lang, required ? "readings.photoRequiredHint" : "readings.photoHint")}
        required={required}
        onBusyChange={setBusy}
        onDoneChange={setPhotos}
        error={photoError}
      />
      <TextField id="note" name="note" label={t(lang, "readings.note")} optionalText={t(lang, "app.optional")} maxLength={300} autoComplete="off" defaultValue={state.values.note} />
      {busy ? <p className="text-sm text-muted-foreground">{t(lang, "upload.wait")}</p> : null}
      <Button type="submit" disabled={pending || busy}>
        {t(lang, billId ? "dispute.submit" : "readings.submit")}
      </Button>
    </form>
  );
}
