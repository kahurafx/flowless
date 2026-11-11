import { enqueueEvent, type Transaction } from "@flowless/db";
import { reminderFee } from "@flowless/db/schema/communications";
import type { ReminderFeeMode } from "@flowless/shared-types";
import { readSetting } from "../../kernel/config-store";
import { reminderFeeDue } from "./events";
import { reminderFeeSetting } from "./settings";
import type { MessageRow } from "./store";

/*
 * The reading-reminder fee (N-06). Off by default. When on, the fee comes due for the account of a
 * `reading_request` message only at the configured moment: when the provider confirms delivery
 * (default) or when the provider accepts it. It is recorded once per message (unique key) and
 * published as `communications.reminder_fee_due`; Billing has no published ad-hoc charge yet, so
 * charging the account is Billing's follow-up. Nothing posted is ever updated.
 */
export async function dueReminderFee(tx: Transaction, organizationId: string, row: MessageRow, moment: ReminderFeeMode): Promise<boolean> {
  if (row.purpose !== "reading_request" || !row.accountId) return false;
  const fee = (await readSetting(tx, reminderFeeSetting)).value;
  if (!fee.enabled || fee.amount <= 0 || fee.mode !== moment) return false;
  const [created] = await tx
    .insert(reminderFee)
    .values({ organizationId, messageId: row.id, accountId: row.accountId, amount: BigInt(fee.amount), currency: fee.currency, mode: fee.mode })
    .onConflictDoNothing()
    .returning({ id: reminderFee.id });
  if (!created) return false;
  await enqueueEvent(tx, {
    organizationId,
    type: reminderFeeDue.type,
    version: reminderFeeDue.version,
    payload: reminderFeeDue.schema.parse({ messageId: row.id, accountId: row.accountId, amount: String(fee.amount), currency: fee.currency, mode: fee.mode, subjectRef: row.subjectRef }),
  });
  return true;
}
