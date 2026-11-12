"use server";

import { redirect } from "next/navigation";
import { getLang, isOrgCode, portalApi, portalPath, refusal } from "@/data/portal/session";
import { cleanPhone, parseMajorAmount, phoneLooksUsable } from "@/lib/portal/format";
import { translator } from "@/lib/portal/i18n";
import { uuidParam } from "@/lib/portal/view";
import { PAY_START, type PayState } from "./pay-state";

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

/**
 * Starts an M-Pesa push (P-01). The amount is typed in major units and becomes minor-unit bigint here, never a
 * float. The device mints `idempotencyKey` once per attempt, so a double tap or a retried post replays the first
 * request instead of prompting the phone twice; then the customer lands on the status page, which survives a reload.
 */
export async function payAction(_: PayState, form: FormData): Promise<PayState> {
  const orgCode = text(form, "orgCode");
  const tr = translator(await getLang());
  if (!isOrgCode(orgCode)) return { ...PAY_START, error: tr("form.tryAgain") };
  const values = { account: text(form, "account"), amount: text(form, "amount"), phone: text(form, "phone") };
  const base: PayState = { ...PAY_START, values };
  const accountId = uuidParam(values.account);
  const currency = text(form, "currency") || "KES";
  const amount = parseMajorAmount(values.amount, currency);
  const fields: PayState["fields"] = {};
  if (!accountId) fields.account = tr("pay.noAccount");
  if (amount === null) fields.amount = tr("pay.badAmount");
  const phone = values.phone.trim() ? cleanPhone(values.phone) : undefined;
  if (phone && !phoneLooksUsable(phone)) fields.phone = tr("pay.badPhone");
  if (Object.keys(fields).length > 0 || !accountId || amount === null) return { ...base, fields };
  // Without scripts the browser sends no key; the server then mints one (a retry of that form is a new payment).
  const idempotencyKey = text(form, "idempotencyKey").trim() || crypto.randomUUID();

  let requestId: string;
  try {
    const started = await (await portalApi()).portal.pay.initiate({ accountId, amount, idempotencyKey, ...(phone ? { phone } : {}) });
    requestId = started.requestId;
  } catch (error) {
    const { kind, message } = refusal(error);
    if (kind === "rate_limited") return { ...base, error: tr("pay.rateLimited") };
    if (kind === "unavailable") return { ...base, error: tr("pay.unavailable") };
    if (kind === "conflict") return { ...base, error: tr("pay.conflict"), newKey: true };
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    if (kind === "invalid") return { ...base, error: message ?? tr("pay.rejected") };
    return { ...base, error: tr("pay.rejected") };
  }
  redirect(portalPath(orgCode, `/pay/${requestId}`));
}
