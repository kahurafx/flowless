import { memberPhone as memberPhoneTable, type Transaction } from "@flowless/db";
import { callingCodeOf, effectivePermissions, parsePhone, parseRoles, type FallbackReason } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { asc, eq, sql } from "drizzle-orm";
import type { AuditNote } from "../trpc";
import { readSetting } from "./config-store";
import { resolveByDedupeKey } from "./exception-store";
import { isForeignKeyViolation } from "./pg-errors";
import { regionalSetting } from "./regional";

/*
 * Staff phone numbers (K-07, N-07). `memberPhone` is the published read: Communications uses it
 * to deliver a notice that names a member and no number, so no module ever reads the table.
 * A number is personal data: only its member and holders of `access:manage` read it (the
 * `access` router), and the audit log records it masked.
 */

/** The member's stored number (international digits), or null: none saved, or not a member. */
export async function memberPhone(tx: Transaction, userId: string): Promise<string | null> {
  const [row] = await tx.select({ phone: memberPhoneTable.phone }).from(memberPhoneTable).where(eq(memberPhoneTable.userId, userId));
  return row?.phone ?? null;
}

export function listMemberPhones(tx: Transaction) {
  return tx
    .select({ userId: memberPhoneTable.userId, phone: memberPhoneTable.phone, updatedAt: memberPhoneTable.updatedAt })
    .from(memberPhoneTable)
    .orderBy(asc(memberPhoneTable.userId));
}

/*
 * A staff SMS that cannot be sent is one exception per member and reason. The keys live here so
 * saving a number can close the ones it fixes without knowing who raised them.
 */
export const STAFF_SMS_PREFIX = "staff_sms:";
export const staffSmsKey = (userId: string, reason: FallbackReason) => `${STAFF_SMS_PREFIX}${userId}:${reason}`;
/** The reasons that were about the number itself, so a new one is worth trying. */
const NUMBER_REASONS: readonly FallbackReason[] = ["no_phone", "placeholder_phone", "opted_out", "delivery_failed"];

/**
 * Who should act on a staff notice that could not be sent: someone who can manage staff (and so
 * their numbers), an owner first. Null only when the organization has nobody who may.
 */
export async function staffSmsOwner(tx: Transaction): Promise<string | null> {
  const members = [...(await tx.execute<{ user_id: string; role: string }>(sql`select user_id, role from kernel.organization_member_roles() order by user_id`))];
  const found = members.find((m) => parseRoles(m.role).includes("owner")) ?? members.find((m) => effectivePermissions(m.role, []).has("access:manage"));
  return found?.user_id ?? null;
}

/** Last three digits only: enough to see that a number changed, not to read it. */
const mask = (phone: string | null) => (phone === null ? null : `${"*".repeat(Math.max(0, phone.length - 3))}${phone.slice(-3)}`);

interface PhoneCtx {
  tx: Transaction;
  organizationId: string;
  session: { user: { id: string } };
  audit(note: AuditNote): Promise<void>;
}

/** Saves or removes (null or empty) a member's number. Saving the same number changes nothing. */
export async function saveMemberPhone(ctx: PhoneCtx, userId: string, typed: string | null): Promise<{ phone: string | null; changed: boolean }> {
  let phone: string | null = null;
  if (typed?.trim()) {
    const parsed = parsePhone(typed, callingCodeOf((await readSetting(ctx.tx, regionalSetting)).value.locale));
    if (parsed.kind !== "valid") throw new TRPCError({ code: "BAD_REQUEST", message: parsed.kind === "invalid" ? parsed.reason : "That phone number is a placeholder" });
    phone = parsed.digits;
  }
  const before = await memberPhone(ctx.tx, userId);
  if (before === phone) return { phone, changed: false };

  if (phone === null) {
    await ctx.tx.delete(memberPhoneTable).where(eq(memberPhoneTable.userId, userId));
  } else {
    const values = { phone, updatedBy: ctx.session.user.id, updatedAt: new Date() };
    try {
      await ctx.tx
        .insert(memberPhoneTable)
        .values({ organizationId: ctx.organizationId, userId, ...values })
        .onConflictDoUpdate({ target: [memberPhoneTable.organizationId, memberPhoneTable.userId], set: values });
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
      throw error;
    }
    for (const reason of NUMBER_REASONS) await resolveByDedupeKey(ctx.tx, staffSmsKey(userId, reason), "A phone number was saved");
  }
  await ctx.audit({ action: "access.set_phone", subjectType: "member", subjectId: userId, before: { phone: mask(before) }, after: { phone: mask(phone) } });
  return { phone, changed: true };
}
