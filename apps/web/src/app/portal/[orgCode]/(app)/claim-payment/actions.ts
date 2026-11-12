"use server";

import { redirect } from "next/navigation";
import { getLang, isOrgCode, portalApi, portalPath, refusal } from "@/data/portal/session";
import { translator } from "@/lib/portal/i18n";

export interface ClaimPaymentState {
  outcome: "matched" | "pending_review" | "not_found" | null;
  error: string | null;
  fields: Partial<Record<"transactionCode" | "accountNumber", string>>;
  values: { transactionCode: string; accountNumber: string };
}

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

/** "This M-Pesa code was my payment" (P-07). The API's answer is the same for a code that exists and one that does not. */
export async function claimPaymentAction(_: ClaimPaymentState, form: FormData): Promise<ClaimPaymentState> {
  const orgCode = text(form, "orgCode");
  const tr = translator(await getLang());
  const values = { transactionCode: text(form, "transactionCode"), accountNumber: text(form, "accountNumber") };
  const base: ClaimPaymentState = { outcome: null, error: null, fields: {}, values };
  if (!isOrgCode(orgCode)) return { ...base, error: tr("form.tryAgain") };
  const fields: ClaimPaymentState["fields"] = {};
  if (values.transactionCode.length < 3) fields.transactionCode = tr("claimpay.code");
  if (!values.accountNumber) fields.accountNumber = tr("claimpay.account");
  if (Object.keys(fields).length > 0) return { ...base, fields };
  try {
    const answer = await (await portalApi()).portal.claim.submit(values);
    return { ...base, outcome: answer.outcome };
  } catch (error) {
    const { kind } = refusal(error);
    if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
    if (kind === "rate_limited") return { ...base, error: tr("claimpay.rateLimited") };
    return { ...base, error: tr("form.tryAgain") };
  }
}
