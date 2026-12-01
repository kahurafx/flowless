"use client";

import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { useMintedId } from "@/components/accounts/reason-form";
import { emptyReading, MeterPicker, ReadingFields, type FoundMeter, type ReadingDraft } from "@/components/metering/meter-fields";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { instantFromWallTime, wallTimeIn } from "@/lib/dates";
import { canConfirmRollover, officePhotoWarning } from "@/lib/metering-view";
import { approveReadingAction, recordReadingAction, voidReadingAction } from "../actions";
import { PhotoField } from "./photo-field";
import { sendReadingPhoto } from "./reading-photo-upload";

/**
 * M-04: office entry of a reading, with its meter photo. Validation runs as for a technician's; a flagged reading waits for
 * review. The reading and photo ids are minted per opening, so a retried submit replays. The reading is saved first, naming
 * the photo's id; once saved, the form is locked and submitting again only retries the upload of that photo.
 */
export function RecordReadingDialog({ timeZone, photoRequired, canApprove }: { timeZone: string; photoRequired: boolean; canApprove: boolean }) {
  const [id, mint] = useMintedId();
  const [photoId, mintPhoto] = useMintedId();
  const [meter, setMeter] = useState<FoundMeter | null>(null);
  const [when, setWhen] = useState(wallTimeIn(new Date(), timeZone));
  const [draft, setDraft] = useState<ReadingDraft>(emptyReading);
  const [photo, setPhoto] = useState<File | null>(null);
  /** The reading once the server has it, with the photo id it holds. */
  const [saved, setSaved] = useState<{ readingId: string; photoFileId: string | null } | null>(null);
  const lostPhoto = saved !== null && saved.photoFileId !== photoId;
  const warning = saved ? null : officePhotoWarning(photoRequired, photo !== null);
  return (
    <ActionDialog
      label="Record a reading"
      icon={<PlusIcon />}
      variant="default"
      title="Record a reading"
      description="Entered by the office. The same checks run as for a technician's reading: a doubtful one is flagged and held out of automatic billing until a reviewer clears it."
      submitLabel={saved ? "Upload photo" : "Record reading"}
      success={photo ? "Photo uploaded" : "Reading recorded"}
      onOpen={() => {
        mint();
        mintPhoto();
        setDraft(emptyReading);
        setPhoto(null);
        setSaved(null);
      }}
      canSubmit={saved ? photo !== null && !lostPhoto : meter !== null && draft.value.trim() !== ""}
      onSubmit={async () => {
        let held = saved;
        if (!held) {
          if (!meter) return { error: "Find the meter first" };
          const result = await recordReadingAction({ id, meterId: meter.id, dialDigits: meter.dialDigits, value: draft.value, readAt: instantFromWallTime(when, timeZone)?.toISOString() ?? "", quality: draft.quality, note: draft.note, rollover: draft.rollover, ...(photo ? { photoFileId: photoId } : {}) }).catch(() => null);
          if (!result) return { error: "No answer from the server. Submit again without changing anything: the reading will not be recorded twice." };
          if (result.error !== null) return { error: result.error };
          held = { readingId: result.data.readingId, photoFileId: result.data.photoFileId };
          setSaved(held);
          if (photo) toast.success("Reading recorded");
        }
        if (!photo) return { error: null };
        // An earlier try, sent without a photo, reached the server: the replay keeps that reading as it was.
        if (held.photoFileId !== photoId) return { error: "The reading was already saved without a photo, so this one cannot be attached to it. It is in the exception queue if a photo is required." };
        // Replacing an earlier announcement removes it, which only an approver may do.
        const sent = await sendReadingPhoto(photo, { fileId: photoId, readingId: held.readingId }, canApprove);
        if (sent.ok) return { error: null };
        return { error: `The reading is saved, but the photo is not. ${sent.message} Upload it here, or later from View on the reading. No missing-photo exception is raised while the reading waits for this photo.` };
      }}
    >
      <fieldset disabled={saved !== null} className="grid min-w-0 gap-4">
        <MeterPicker id="record-meter" found={meter} onFound={setMeter} />
        <div className="grid gap-1.5">
          <Label htmlFor="record-when">Read at</Label>
          <Input id="record-when" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="w-auto" required />
        </div>
        <ReadingFields idPrefix="record" draft={draft} onChange={setDraft} digits={meter?.dialDigits} legend="Reading" />
      </fieldset>
      {saved && (
        <p role="status" className="rounded-lg bg-muted p-3 text-sm">
          Reading saved. {lostPhoto ? "It holds no photo from this form." : "Only the photo is still to be uploaded; you can choose it again."}
        </p>
      )}
      {!lostPhoto && <PhotoField id="record-photo" label="Photo of the meter (optional)" onChange={setPhoto} {...(warning ? { describedBy: "record-photo-warning" } : {})} />}
      {warning && (
        <p id="record-photo-warning" role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          {warning}
        </p>
      )}
    </ActionDialog>
  );
}

/** M-05, M-07: a reviewer clears a flagged reading (confirming a rollover where it fits) or voids it. Both need a reason. */
export function ReviewButtons({ readingId, flags, rolloverConfirmed }: { readingId: string; flags: readonly string[]; rolloverConfirmed: boolean }) {
  const [reason, setReason] = useState("");
  const [rollover, setRollover] = useState(false);
  const candidate = canConfirmRollover({ flags, rolloverConfirmed });
  return (
    <div className="flex gap-1.5">
      <ActionDialog
        label="Approve"
        icon={<CheckIcon />}
        title="Approve this reading"
        description={candidate ? "The dial dropped below the previous reading. Confirm it went round and the units will count the wrap, or approve it as it stands." : "Clears the reading for billing. The flags stay on record."}
        submitLabel={rollover ? "Approve as rollover" : "Approve"}
        success="Reading approved"
        onOpen={() => {
          setReason("");
          setRollover(false);
        }}
        canSubmit={reason.trim() !== ""}
        onSubmit={async () => ({ error: (await approveReadingAction({ readingId, rollover, reason })).error })}
      >
        {candidate && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rollover} onChange={(e) => setRollover(e.target.checked)} />
            Confirm rollover: the dial went round
          </label>
        )}
        <div className="grid gap-2">
          <Label htmlFor={`approve-${readingId}`}>Reason</Label>
          <Textarea id={`approve-${readingId}`} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
        </div>
      </ActionDialog>
      <VoidButton readingId={readingId} />
    </div>
  );
}

/** Takes a reading out of use; it stays in the history. */
export function VoidButton({ readingId }: { readingId: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Void"
      icon={<XIcon />}
      variant="ghost"
      title="Void this reading"
      description="The reading is taken out of use but stays in the history. A bill already made on it will need a correction."
      submitLabel="Void reading"
      success="Reading voided"
      onOpen={() => setReason("")}
      canSubmit={reason.trim() !== ""}
      onSubmit={async () => ({ error: (await voidReadingAction({ readingId, reason })).error })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`void-${readingId}`}>Reason</Label>
        <Textarea id={`void-${readingId}`} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} required />
      </div>
    </ActionDialog>
  );
}
