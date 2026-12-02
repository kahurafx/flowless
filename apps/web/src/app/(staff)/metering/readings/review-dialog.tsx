"use client";

import { EyeIcon, TriangleAlertIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { ReadingRow } from "@/data/metering";
import { formatWhen } from "@/lib/dates";
import { QUALITY_LABELS, SOURCE_LABELS, approvalCaution, canSendPendingPhoto, flagMarks, missingPhotoOffer, photoDisplay, reviewActions, unitsText } from "@/lib/metering-view";
import { formatPosition } from "@/lib/position-format";
import { acceptMissingPhotoAction, readingPhotoAction } from "../actions";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PhotoField } from "./photo-field";
import { ReviewButtons, VoidButton } from "./reading-dialogs";
import { ReadingStatusMarks } from "./status-marks";
import { sendReadingPhoto } from "./reading-photo-upload";

type Loaded = NonNullable<Awaited<ReturnType<typeof readingPhotoAction>>["data"]>;
type PhotoState = { state: "loading" } | { state: "failed"; message: string } | ({ state: "ready" } & Loaded);

interface Viewer {
  userId: string;
  canApprove: boolean;
  canCapture: boolean;
  /** `exceptions:resolve`: may close a missing-photo item. */
  canResolve: boolean;
}

/**
 * M-04, K-08: one reading beside its meter photo, to confirm it. The photo link expires, so it is asked for each time the
 * dialog opens. Approve and Void are the table's own dialogs, offered on the same readings.
 */
export function ReadingReviewDialog({
  reading: r,
  meter,
  account,
  reader,
  locale,
  timeZone,
  viewer,
  controlled,
}: {
  reading: ReadingRow;
  meter: string;
  account: string | null;
  reader: string;
  locale: string;
  timeZone: string;
  viewer: Viewer;
  /** Open it from a link (the exception queue) instead of from its own button. */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const [photo, setPhoto] = useState<PhotoState>({ state: "loading" });
  // Only the newest request may fill the dialog.
  const request = useRef(0);
  const fetchPhoto = async (): Promise<PhotoState> => {
    const result = await readingPhotoAction(r.id).catch(() => null);
    if (!result || result.error !== null) return { state: "failed", message: result?.error ?? "The photo could not be loaded." };
    return { state: "ready", ...result.data };
  };
  const load = async () => {
    const mine = ++request.current;
    setPhoto({ state: "loading" });
    const next = await fetchPhoto();
    if (mine === request.current) setPhoto(next);
  };
  // Opened by a link, no change event fires: load once when it first shows (the state starts as loading).
  const linkedOpen = controlled?.open ?? false;
  useEffect(() => {
    if (!linkedOpen) return;
    const mine = ++request.current;
    void fetchPhoto().then((next) => {
      if (mine === request.current) setPhoto(next);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedOpen]);
  const actions = reviewActions(r, viewer.canApprove);
  const when = (d: Date) => formatWhen(d, locale, timeZone);
  const marks = flagMarks(r.flags);
  return (
    <Dialog {...(controlled ? { open: controlled.open } : {})} onOpenChange={(open) => (controlled ? controlled.onOpenChange(open) : open && void load())}>
      {!controlled && (
        <DialogTrigger render={<Button variant="outline" size="sm" aria-label={`View reading ${r.value} on meter ${meter}`} />}>
          <EyeIcon />
          View
        </DialogTrigger>
      )}
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            Reading {r.value} on meter {meter}
          </DialogTitle>
          <DialogDescription>Compare the dial in the photo with the value entered.</DialogDescription>
        </DialogHeader>
        <div className="grid items-start gap-4 md:grid-cols-2">
          <section aria-label="Meter photo" aria-live="polite" className="grid min-w-0 gap-2">
            <Photo state={photo} reading={r} viewer={viewer} when={when} retry={() => void load()} />
            {photo.state === "ready" && <MissingPhotoItem exceptionId={photo.photo.missingPhotoExceptionId} canResolve={viewer.canResolve} done={() => void load()} />}
          </section>
          <section aria-label="Reading" className="grid min-w-0 gap-3">
            <div className="flex flex-wrap items-center gap-1">
              <ReadingStatusMarks reading={r} />
            </div>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <Fact term="Dial">
                <span className="text-3xl font-semibold tabular">{r.value}</span>
              </Fact>
              <Fact term="Units">
                <span className="text-3xl font-semibold tabular">{r.units ?? "-"}</span>
                {r.units === null && <span className="block text-xs text-muted-foreground">{unitsText(r)}</span>}
              </Fact>
              <Fact term="Previous reading">
                <span className="tabular">{r.previousValue ?? "None"}</span>
              </Fact>
              <Fact term="Read">{when(r.readAt)}</Fact>
              <Fact term="Source">
                {SOURCE_LABELS[r.source]}
                {r.purpose !== "routine" && (
                  <Badge variant="outline" className="ml-1">
                    {r.purpose}
                  </Badge>
                )}
              </Fact>
              <Fact term="Reader">{reader || "Not recorded"}</Fact>
              <Fact term="Account">{account ? <Link href={`/accounts/${encodeURIComponent(account)}`} className="text-primary hover:underline">{account}</Link> : "-"}</Fact>
              <Fact term="Quality">{QUALITY_LABELS[r.quality]}</Fact>
              {r.latitude !== null && r.longitude !== null && (
                <Fact term="Reading GPS">
                  <span className="tabular">{formatPosition({ latitude: r.latitude, longitude: r.longitude })}</span>
                </Fact>
              )}
              {r.note && (
                <div className="col-span-2">
                  <dt className="label-caps text-muted-foreground">Note</dt>
                  <dd className="break-words">{r.note}</dd>
                </div>
              )}
            </dl>
            {marks.length > 0 && (
              <ul aria-label="Checks" className="flex flex-wrap gap-1">
                {marks.map((f) => (
                  <li key={f.code}>
                    <Badge variant={f.blocking ? "destructive" : "secondary"}>{f.label}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        {actions && (
          <>
            {approvalCaution(r) && <p className="text-sm text-muted-foreground">No check blocks this reading, but it is not cleared. Approving it makes it billable and the baseline for the next reading.</p>}
            <DialogFooter>{actions === "review" ? <ReviewButtons readingId={r.id} flags={r.flags} rolloverConfirmed={r.rolloverConfirmed} /> : <VoidButton readingId={r.id} />}</DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * An open "no photo" item on the reading: closing it accepts the reading as it is. It is the exception's own Resolve, so
 * the reading's billing status does not change; Approve is the separate step that clears a flagged reading.
 */
function MissingPhotoItem({ exceptionId, canResolve, done }: { exceptionId: string | null; canResolve: boolean; done: () => void }) {
  const offer = missingPhotoOffer(exceptionId, canResolve);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!exceptionId || !offer) return null;
  if (offer === "ask") {
    return (
      <Warning title="A missing-photo item is open for this reading">
        <p>Closing it takes the exceptions:resolve permission (by default owners, admins, managers, supervisors, accountants and clerks have it). Ask one of them to close it from the exception queue.</p>
      </Warning>
    );
  }
  return (
    <form
      className="grid gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const result = await acceptMissingPhotoAction({ exceptionId, note }).catch(() => null);
        setBusy(false);
        if (!result || result.error !== null) setError(result?.error ?? "No answer from the server. Try again.");
        else {
          toast.success("Accepted without a photo");
          done();
        }
      }}
    >
      <p className="font-medium">A missing-photo item is open for this reading</p>
      <p className="text-muted-foreground">Accept the reading without a photo to close the item. This does not approve the reading or change whether it is billed.</p>
      <Label htmlFor={`accept-${exceptionId}`}>Why is it accepted without a photo?</Label>
      <Textarea id={`accept-${exceptionId}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} required />
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" variant="outline" className="justify-self-start" disabled={busy || note.trim() === ""}>
        Accept without photo
      </Button>
    </form>
  );
}

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label-caps text-muted-foreground">{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Warning({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="grid gap-1 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <TriangleAlertIcon className="size-4 shrink-0" aria-hidden />
        {title}
      </p>
      {children}
    </div>
  );
}

function Photo({ state, reading, viewer, when, retry }: { state: PhotoState; reading: ReadingRow; viewer: Viewer; when: (d: Date) => string; retry: () => void }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (state.state === "loading") {
    return (
      <>
        <Skeleton className="aspect-4/3 w-full" />
        <p className="sr-only">Loading the photo</p>
      </>
    );
  }
  if (state.state === "failed") {
    return (
      <Warning title="The photo could not be loaded">
        <p>{state.message}</p>
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={retry}>
          Try again
        </Button>
      </Warning>
    );
  }
  const { photo, earlier } = state;
  const shown = photoDisplay(photo, photo.status === "uploaded" && broken === photo.url);
  const inherited = photo.status !== "none" && photo.inheritedFromReadingId !== null;
  const holder = inherited ? earlier : reading;
  return (
    <>
      {inherited && (
        <Warning title="Photo of an earlier reading">
          <p>
            It belongs to the reading that this one replaced
            {earlier ? `: ${earlier.value}, read ${when(earlier.readAt)}` : ""}. The dial in it may not match the value here.
          </p>
        </Warning>
      )}
      {photo.status === "none" && (
        <Warning title="No photo">
          <p>Nothing shows what the meter said. A photo cannot be added to a reading saved without one.</p>
        </Warning>
      )}
      {photo.status === "pending" && (
        <>
          <Warning title="Photo not uploaded yet">
            <p>
              {holder?.source === "office"
                ? "The reading names a photo that never arrived. Nothing chases it."
                : "The reading names a photo that has not arrived. The device or customer that took the reading sends it."}
            </p>
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={retry}>
              Check again
            </Button>
          </Warning>
          {holder && canSendPendingPhoto(holder, viewer, inherited) && <SendPending ids={{ fileId: photo.fileId, readingId: photo.inheritedFromReadingId ?? reading.id }} replace={viewer.canApprove} done={retry} />}
        </>
      )}
      {shown === "no_storage" && (
        <Warning title="The photo cannot be shown">
          <p>File storage isn&apos;t set up for this environment, so there is no link to open.</p>
        </Warning>
      )}
      {photo.status === "uploaded" && (shown === "image" || shown === "unshowable") && (
        <>
          {shown === "image" ? (
            // A short-lived storage link, not a known host.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={photo.url} alt={`Meter photo for ${inherited ? "the earlier reading" : `reading ${reading.value}`}`} onError={() => setBroken(photo.url)} className="max-h-[60dvh] w-full rounded-lg border bg-muted object-contain" />
          ) : (
            <Warning title="The photo cannot be shown here">
              <p>This browser may not display this kind of file ({photo.mimeType}), or the link has expired. Open or download it instead.</p>
              <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => {
                setBroken(null);
                retry();
              }}>
                Try again
              </Button>
            </Warning>
          )}
          <p className="text-xs break-words text-muted-foreground">
            <a href={photo.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
              Open {photo.fileName} full size
            </a>
            {photo.latitude !== null && photo.longitude !== null && <span className="block tabular">Photo GPS {formatPosition({ latitude: photo.latitude, longitude: photo.longitude })}</span>}
          </p>
        </>
      )}
    </>
  );
}

/** Uploads the missing photo of an office entry under the file id the reading already names. */
function SendPending({ ids, replace, done }: { ids: { fileId: string; readingId: string }; replace: boolean; done: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="grid gap-2">
      <PhotoField id={`pending-${ids.fileId}`} label="Add the photo taken for this reading" onChange={setFile} />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        className="justify-self-start"
        disabled={!file || busy}
        onClick={async () => {
          if (!file) return;
          setBusy(true);
          setError(null);
          const sent = await sendReadingPhoto(file, ids, replace);
          setBusy(false);
          if (sent.ok) done();
          else setError(sent.message);
        }}
      >
        {busy ? "Uploading..." : "Upload photo"}
      </Button>
    </div>
  );
}

/**
 * The review dialog opened by a link (`/metering/readings?reading=<id>`, from the exception queue). The reading was fetched by
 * id on the server, so it need not be on the page of the list. Closing goes to `closeHref`, the same page without the
 * parameter, so a refresh or the back button does not open it again.
 */
export function LinkedReadingReview({ closeHref, ...props }: Omit<React.ComponentProps<typeof ReadingReviewDialog>, "controlled"> & { closeHref: string }) {
  const [open, setOpen] = useState(true);
  const router = useRouter();
  return (
    <ReadingReviewDialog
      {...props}
      controlled={{
        open,
        onOpenChange: (next) => {
          setOpen(next);
          if (!next) router.replace(closeHref, { scroll: false });
        },
      }}
    />
  );
}
