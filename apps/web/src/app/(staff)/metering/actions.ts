"use server";

import { METER_DIRECTIONS, METER_KINDS, METER_STATUSES, READING_QUALITIES, type FileMimeType, type MeterKind, type MeterStatus } from "@flowless/shared-types";
import { orNull } from "@/data/accounts";
import { billingAction } from "@/data/billing-run";
import { runAction } from "@/data/run-action";
import { getApi } from "@/data/session";
import { parseDial, REMOVE_TARGETS } from "@/lib/metering-view";
import { optionalText } from "@/lib/optional-text";

/*
 * Server actions for the meter register, readings, rounds and handovers (M-01 to M-12). Each
 * command carries the id its dialog minted, so a retried submit replays. Dates arrive as ISO
 * instants made in the browser from what was typed on the organization's clock. The procedures
 * check licence, permission and scope; a refusal is the dialog's message.
 */

/** The meter-change dialogs refresh the page themselves when they close: a refresh now could remove the button that owns the dialog while a photo is still to upload. */
const NO_REFRESH = { refresh: false } as const;

const quality = (q: string) => READING_QUALITIES.find((x) => x === q) ?? "good";
const at = (iso: string) => (Number.isNaN(Date.parse(iso)) ? null : new Date(iso));

export async function registerMeterAction(input: { id: string; serial: string; model: string; dialDigits: string; status: "procured" | "in_stock"; kind: string; dmaId: string; direction?: string; note: string }) {
  const digits = Number(input.dialDigits);
  if (!Number.isInteger(digits) || digits < 1 || digits > 12) return { error: "Dial digits: a whole number from 1 to 12" } as const;
  const kind: MeterKind = METER_KINDS.find((k) => k === input.kind) ?? "customer";
  if (kind !== "customer" && !input.dmaId) return { error: "A bulk or master meter measures a DMA: choose one" } as const;
  const direction = kind === "customer" ? undefined : METER_DIRECTIONS.find((d) => d === input.direction);
  return billingAction((api) =>
    api.metering.meters
      .register({ id: input.id, serial: input.serial.trim(), dialDigits: digits, status: input.status, kind, ...(kind !== "customer" && input.dmaId ? { dmaId: input.dmaId } : {}), ...(direction ? { direction } : {}), ...optionalText("model", input.model), ...optionalText("note", input.note) })
      .then((m) => ({ id: m.meter.id })),
  );
}

export async function changeMeterStatusAction(input: { id: string; meterId: string; to: string; reason: string }) {
  const to: MeterStatus | undefined = METER_STATUSES.find((s) => s === input.to);
  if (!to) return { error: "Choose a status" } as const;
  return billingAction((api) => api.metering.meters.changeStatus({ id: input.id, meterId: input.meterId, to, reason: input.reason.trim() }).then(() => null));
}

/** Finds a meter by its exact serial (case ignored), for forms that pick a second meter. */
export async function findMeterBySerialAction(serial: string) {
  const text = serial.trim();
  if (!text) return { error: "Type the meter's serial number" } as const;
  const { api } = await getApi();
  const { meters } = await api.metering.meters.list({ search: text, limit: 20 });
  const found = meters.find((m) => m.serial.toLowerCase() === text.toLowerCase());
  if (!found) return { error: `No meter with serial ${text}` } as const;
  return { error: null, data: { id: found.id, serial: found.serial, dialDigits: found.dialDigits, status: found.status } } as const;
}

/** The service points of an account, for choosing where to install a meter. */
export async function servicePointsOfAccountAction(number: string) {
  const text = number.trim();
  if (!text) return { error: "Type the account number" } as const;
  const { api } = await getApi();
  const account = await orNull(api.accounts.get({ number: text }));
  if (!account) return { error: `No account ${text}, or it is outside the areas you can see` } as const;
  const points = await api.accounts.servicePoints.list({ accountId: account.id, limit: 50 });
  return { error: null, data: { accountName: account.customerName, points: points.map((p) => ({ id: p.id, address: p.address || "No address", status: p.connectionStatus })) } } as const;
}

/** A boundary reading of a meter change as the form has it: with the reading id and photo id the browser minted, if it has a photo. */
type Boundary = { value: string; quality: string; note: string; rollover: boolean; id?: string; photoFileId?: string } | null;

/** What the browser needs to upload the photo of a boundary reading: the reading, and the photo id the server holds for it. */
const held = (r: { id: string; photoFileId: string | null } | null) => (r ? { readingId: r.id, photoFileId: r.photoFileId } : null);

function boundary(b: Boundary, digits: number, label: string) {
  if (!b) return { ok: true as const, value: undefined };
  const dial = parseDial(b.value, digits);
  if (!dial.ok) return { ok: false as const, error: `${label}: ${dial.problem}` };
  return { ok: true as const, value: { ...(b.id ? { id: b.id } : {}), ...(b.photoFileId ? { photoFileId: b.photoFileId } : {}), value: dial.value, source: "office" as const, quality: quality(b.quality), rolloverConfirmed: b.rollover, ...optionalText("note", b.note) } };
}

export async function installMeterAction(input: { id: string; meterId: string; dialDigits: number; servicePointId: string; installedAt: string; initial: Boundary }) {
  const when = at(input.installedAt);
  if (!when) return { error: "Choose when it was installed" } as const;
  if (!input.servicePointId) return { error: "Choose the service point" } as const;
  const initial = boundary(input.initial, input.dialDigits, "Initial reading");
  if (!initial.ok) return { error: initial.error } as const;
  return billingAction((api) =>
    api.metering.installations.install({ id: input.id, meterId: input.meterId, servicePointId: input.servicePointId, installedAt: when, ...(initial.value ? { initialReading: initial.value } : {}) }).then((r) => ({ initial: held(r.initialReading) })),
    NO_REFRESH,
  );
}

export async function removeMeterAction(input: { id: string; meterId: string; dialDigits: number; removedAt: string; to: string; reason: string; final: Boundary }) {
  const when = at(input.removedAt);
  const to = REMOVE_TARGETS.find((t) => t === input.to);
  if (!when) return { error: "Choose when it was removed" } as const;
  if (!to) return { error: "Choose where the meter goes next" } as const;
  const final = boundary(input.final, input.dialDigits, "Final reading");
  if (!final.ok) return { error: final.error } as const;
  return billingAction((api) => api.metering.installations.remove({ id: input.id, meterId: input.meterId, removedAt: when, to, reason: input.reason.trim(), ...(final.value ? { finalReading: final.value } : {}) }).then((r) => ({ final: held(r.finalReading) })), NO_REFRESH);
}

export async function replaceMeterAction(input: {
  id: string;
  oldMeterId: string;
  oldDigits: number;
  newMeterId: string;
  newDigits: number;
  replacedAt: string;
  reason: string;
  final: NonNullable<Boundary>;
  initial: NonNullable<Boundary>;
}) {
  const when = at(input.replacedAt);
  if (!when) return { error: "Choose when the meter was replaced" } as const;
  const final = boundary(input.final, input.oldDigits, "Final reading of the old meter");
  const initial = boundary(input.initial, input.newDigits, "Initial reading of the new meter");
  if (!final.ok) return { error: final.error } as const;
  if (!initial.ok) return { error: initial.error } as const;
  if (!final.value || !initial.value) return { error: "Both readings are needed" } as const;
  return billingAction((api) =>
    api.metering.installations.replace({ id: input.id, oldMeterId: input.oldMeterId, newMeterId: input.newMeterId, replacedAt: when, reason: input.reason.trim(), finalReading: final.value!, initialReading: initial.value! }).then((r) => ({ final: held(r.finalReading), initial: held(r.initialReading) })),
    NO_REFRESH,
  );
}

/**
 * Office entry of a reading (M-04): the meter by id, the dial as digits, and the id its photo will be uploaded under, if one
 * was chosen. The result says which photo the reading holds (a replay keeps the first call's) and if validation flagged it.
 */
export async function recordReadingAction(input: { id: string; meterId: string; dialDigits: number; value: string; readAt: string; quality: string; note: string; rollover: boolean; photoFileId?: string }) {
  const dial = parseDial(input.value, input.dialDigits);
  if (!dial.ok) return { error: dial.problem } as const;
  const when = at(input.readAt);
  if (!when) return { error: "Choose when the meter was read" } as const;
  return billingAction((api) =>
    api.metering.readings
      .record({ id: input.id, meterId: input.meterId, value: dial.value, readAt: when, source: "office", quality: quality(input.quality), rolloverConfirmed: input.rollover, ...(input.photoFileId ? { photoFileId: input.photoFileId } : {}), ...optionalText("note", input.note) })
      .then((r) => ({ flags: r.reading.flags, cleared: r.reading.cleared, replayed: r.replayed, readingId: r.reading.id, photoFileId: r.reading.photoFileId })),
  );
}

/** The photo of a reading (M-04) with a link that expires, so it is asked for each time; an inherited one comes with its earlier reading. */
export async function readingPhotoAction(readingId: string) {
  return runAction(
    async (api) => {
      const photo = await api.metering.readings.photo({ readingId });
      const from = photo.status === "none" ? null : photo.inheritedFromReadingId;
      const earlier = from ? await orNull(api.metering.readings.get({ readingId: from })) : null;
      return { photo, earlier: earlier && { value: earlier.value, readAt: earlier.readAt, source: earlier.source, readerUserId: earlier.readerUserId } };
    },
    { refresh: false },
  );
}

/**
 * Closes the open missing-photo item of a reading with a note (M-04, NF-24). This is `exceptions.resolve`, not Approve:
 * approving would clear an uncleared reading for billing, which accepting a missing photo must never do.
 */
export async function acceptMissingPhotoAction(input: { exceptionId: string; note: string }) {
  const note = input.note.trim();
  if (!note) return { error: "Say why the reading is accepted without a photo" } as const;
  return runAction((api) => api.exceptions.resolve({ id: input.exceptionId, note }).then(() => null), { refresh: false });
}

/* The three steps of a reading's photo upload (K-08), under the file subject `reading`. */

export async function announceReadingPhotoAction(input: { id: string; readingId: string; fileName: string; mimeType: FileMimeType; sizeBytes: number; capturedAt: string }) {
  const { readingId, capturedAt, fileName, ...rest } = input;
  const taken = at(capturedAt);
  return runAction((api) => api.files.announce({ ...rest, fileName: fileName.slice(0, 200) || "photo", subjectKind: "reading", subjectId: readingId, ...(taken ? { capturedAt: taken } : {}) }), { refresh: false });
}

export async function confirmReadingPhotoAction(id: string) {
  return runAction((api) => api.files.confirm({ id }), { refresh: false });
}

export async function removeReadingPhotoAction(id: string) {
  return runAction((api) => api.files.remove({ id }).then(() => null), { refresh: false });
}

export async function approveReadingAction(input: { readingId: string; rollover: boolean; reason: string }) {
  return billingAction((api) => api.metering.readings.approve({ readingId: input.readingId, rollover: input.rollover, reason: input.reason.trim() }).then(() => null));
}

export async function voidReadingAction(input: { readingId: string; reason: string }) {
  return billingAction((api) => api.metering.readings.void({ readingId: input.readingId, reason: input.reason.trim() }).then(() => null));
}

export async function takeSnapshotAction(input: { routeId: string; cycleDate: string }) {
  if (!input.routeId) return { error: "Choose a route" } as const;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.cycleDate)) return { error: "Choose the cycle date" } as const;
  return billingAction((api) => api.metering.snapshots.take({ routeId: input.routeId, cycleDate: input.cycleDate }).then((r) => ({ id: r.snapshot.id, replayed: r.replayed })));
}

/** The actual readings of a handover's meter, for choosing the closing reading. */
export async function closingCandidatesAction(meterId: string) {
  const { api } = await getApi();
  const rows = await api.metering.readings.list({ meterId, status: "valid", limit: 20 });
  return rows.filter((r) => r.kind === "actual").map((r) => ({ id: r.id, value: r.value, readAt: r.readAt.toISOString() }));
}

export async function linkClosingAction(input: { handoverId: string; readingId: string }) {
  if (!input.readingId) return { error: "Choose the closing reading" } as const;
  return billingAction((api) => api.metering.handovers.linkClosing(input).then(() => null));
}
