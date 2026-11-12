"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { getLang, isOrgCode, portalApi, portalPath, refusal } from "@/data/portal/session";
import { translator } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { COMPLAINT_START, type ComplaintState } from "./complaint-state";

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};
const photoIds = (form: FormData) => [...new Set(form.getAll("photoFileIds").flatMap((v) => (typeof v === "string" && uuidParam(v) ? [v] : [])))].slice(0, 5);

/** Sends a complaint (the browser mints its id, so a repeated post returns the same complaint) and opens it. */
export async function createComplaintAction(_: ComplaintState, form: FormData): Promise<ComplaintState> {
  const orgCode = text(form, "orgCode");
  const tr = translator(await getLang());
  const values = { category: text(form, "category"), account: text(form, "account"), body: text(form, "body").trim() };
  const base: ComplaintState = { ...COMPLAINT_START, values };
  if (!isOrgCode(orgCode)) return { ...base, error: tr("form.tryAgain") };
  const fields: ComplaintState["fields"] = {};
  if (!values.category) fields.category = tr("complaints.categoryRequired");
  if (!values.body) fields.body = tr("complaints.bodyRequired");
  if (Object.keys(fields).length > 0) return { ...base, fields };
  const id = uuidParam(text(form, "complaintId")) ?? crypto.randomUUID();
  const accountId = uuidParam(values.account);
  try {
    await (await portalApi()).portal.complaints.create({ id, category: values.category, body: values.body, fileIds: photoIds(form), ...(accountId ? { accountId } : {}) });
  } catch (error) {
    const { kind, message } = refusal(error);
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    if (kind === "rate_limited") return { ...base, error: message ?? tr("complaints.limit") };
    if (kind === "conflict") return { ...base, error: tr("form.conflict"), newKey: true };
    return { ...base, error: message ?? tr("form.tryAgain") };
  }
  redirect(`${portalPath(orgCode, `/complaints/${id}`)}?sent=1`);
}

/** A follow-up message on a complaint. On a resolved complaint it opens it again (the API decides). */
export async function addNoteAction(_: ComplaintState, form: FormData): Promise<ComplaintState> {
  const orgCode = text(form, "orgCode");
  const tr = translator(await getLang());
  const base: ComplaintState = { ...COMPLAINT_START, values: { category: "", account: "", body: text(form, "body") } };
  const id = uuidParam(text(form, "complaintId"));
  const body = text(form, "body").trim();
  if (!isOrgCode(orgCode) || !id) return { ...base, error: tr("form.tryAgain") };
  if (!body) return { ...base, fields: { body: tr("complaints.bodyRequired") } };
  try {
    await (await portalApi()).portal.complaints.addNote({ id, body, fileIds: photoIds(form) });
  } catch (error) {
    const { kind, message } = refusal(error);
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    return { ...base, error: message ?? tr("form.tryAgain") };
  }
  refresh();
  return { ...COMPLAINT_START, sent: true };
}
