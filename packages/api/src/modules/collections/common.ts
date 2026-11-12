import type { Transaction } from "@flowless/db";
import { todayIn } from "@flowless/shared-types";
import { readSetting } from "../../kernel/config-store";
import { regionalSetting } from "../../kernel/regional";

/** Today's date in the organization's time zone (the day overdue is counted from). */
export async function todayOf(tx: Transaction, now: Date = new Date()): Promise<string> {
  return todayIn((await readSetting(tx, regionalSetting)).value.timeZone, now);
}
