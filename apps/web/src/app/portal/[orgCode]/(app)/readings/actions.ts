"use server";

import { parseDialValue } from "@flowless/shared-types";
import { redirect } from "next/navigation";
import { getLang, isOrgCode, portalApi, portalPath, refusal } from "@/data/portal/session";
import { digitsOnly } from "@/lib/portal/format";
import { translator, type Translate } from "@/lib/portal/i18n";
import { photoNeeded } from "@/lib/portal/upload";
import { uuidParam } from "@/lib/portal/view";
import { READING_START, type ReadingState } from "./reading-state";

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

function failure(tr: Translate, kind: string, message: string | null): string {
  if (kind === "rate_limited") return message ?? tr("signin.rateLimited");
  if (kind === "conflict") return tr("form.conflict");
  return message ?? tr("form.tryAgain");
}

/**
 * Sends a meter reading, either on its own (M-03) or against an issued bill ("my reading is different", M-11).
 * The dial value is checked against the meter's width, and the photo against the organization's rule, here as well
 * as in the form; the reading id is minted by the browser for this attempt, so a repeated post replays instead of
 * sending twice.
 */
export async function submitReadingAction(_: ReadingState, form: FormData): Promise<ReadingState> {
  const orgCode = text(form, "orgCode");
  const tr = translator(await getLang());
  const billId = uuidParam(text(form, "billId"));
  const values = { meter: text(form, "meter"), value: digitsOnly(text(form, "value")), note: text(form, "note").trim().slice(0, 300) };
  const base: ReadingState = { ...READING_START, values };
  if (!isOrgCode(orgCode)) return { ...base, error: tr("form.tryAgain") };
  const api = await portalApi();

  // The meter (and so the dial's width and the photo rule) is one of the viewer's: look it up, never trust the form.
  let meters: Awaited<ReturnType<typeof api.portal.readings.meters>>;
  try {
    meters = await api.portal.readings.meters();
  } catch (error) {
    const { kind } = refusal(error);
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    return { ...base, error: tr("app.unavailable.body") };
  }
  const meter = meters.find((m) => m.meterId === values.meter);
  const fields: ReadingState["fields"] = {};
  if (!meter) fields.meter = tr("readings.pickMeter");
  const parsed = meter ? parseDialValue(values.value, meter.dialDigits) : null;
  if (meter && parsed && !parsed.ok) fields.value = values.value === "" ? tr("readings.empty.value") : /^\d+$/.test(values.value) ? tr("readings.tooLong") : tr("readings.digitsOnly");
  const photoFileId = uuidParam(text(form, "photoFileId"));
  if ((meter || billId) && !photoFileId && photoNeeded(Boolean(billId), meter)) fields.photo = tr("readings.photoRequired");
  if (Object.keys(fields).length > 0 || !meter || !parsed || !parsed.ok) return { ...base, fields };
  const id = uuidParam(text(form, "readingId")) ?? crypto.randomUUID();

  try {
    const common = { id, meterId: meter.meterId, value: parsed.value, note: values.note, ...(photoFileId ? { photoFileId } : {}) };
    if (billId) {
      const done = await api.portal.bills.disputeReading({ ...common, billId });
      return { ...base, sent: { reference: done.reference, status: done.status, outsideWindow: done.outsideWindow } };
    }
    const done = await api.portal.readings.submit({ ...common, accountId: meter.accountId });
    return { ...base, sent: { reference: done.reference, status: done.status, outsideWindow: false } };
  } catch (error) {
    const { kind, message } = refusal(error);
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    return { ...base, error: failure(tr, kind, message), newKey: kind === "conflict" };
  }
}
