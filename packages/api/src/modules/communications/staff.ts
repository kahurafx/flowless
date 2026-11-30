import type { Transaction } from "@flowless/db";
import type { FallbackReason } from "@flowless/shared-types";
import { raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { staffSmsKey, staffSmsOwner } from "../../kernel/member-phone";

/*
 * Messages to staff (K-07, N-07): a notice that names a member. They follow the same rules as a
 * customer's (opt-out, wallet, one message per subject) with two differences. One that cannot be
 * sent is never listed in the customer fallback queue or print list: it is one exception per
 * member and reason (NF-24). And the number is the member's own, so message reads do not show it.
 */

const WHY: Record<FallbackReason, string> = {
  no_phone: "the member has no phone number",
  placeholder_phone: "the member's phone number is a placeholder",
  no_email: "the member has no email address",
  opted_out: "the number opted out of SMS",
  wallet_empty: "the SMS wallet is empty",
  delivery_failed: "delivery failed",
  no_template: "there is no usable template",
  provider_unavailable: "no provider handles this channel",
};

export async function raiseStaffSms(tx: Transaction, organizationId: string, userId: string, reason: FallbackReason, detail: string): Promise<void> {
  await raiseException(tx, organizationId, {
    type: "UNDELIVERED_MESSAGE",
    source: "communications",
    title: `A message to a staff member was not sent: ${WHY[reason]}`,
    detail: detail.slice(0, 500),
    subject: { kind: "member", ref: userId },
    ownerUserId: await staffSmsOwner(tx),
    dedupeKey: staffSmsKey(userId, reason),
  });
}

/** What a message accepted by the provider proves is fixed; a failed delivery is only disproved by a delivery. */
const PROVED_BY_ACCEPTANCE: readonly FallbackReason[] = ["no_phone", "placeholder_phone", "opted_out", "no_template", "provider_unavailable"];

export async function resolveStaffSms(tx: Transaction, userId: string, proof: "submitted" | "delivered"): Promise<void> {
  const reasons = proof === "delivered" ? [...PROVED_BY_ACCEPTANCE, "delivery_failed" as const] : PROVED_BY_ACCEPTANCE;
  for (const reason of reasons) await resolveByDedupeKey(tx, staffSmsKey(userId, reason), `A later message to this member was ${proof}`);
}

export const STAFF_RECIPIENT = "staff member";

/** Provider texts may quote the number, in international or national form. */
export function redactNumber(text: string, number: string): string {
  return [`+${number}`, number, `0${number.slice(-9)}`].reduce((out, form) => out.replaceAll(form, STAFF_RECIPIENT), text);
}
