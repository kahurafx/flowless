import {claimCode, customerIdentity, otpChallenge} from "@flowless/db/schema/portal";
import {callingCodeOf, parsePhone} from "@flowless/shared-types";
import {TRPCError} from "@trpc/server";
import {and, desc, eq, sql} from "drizzle-orm";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {readSetting} from "../../kernel/config-store";
import {regionalSetting} from "../../kernel/regional";
import {customersByPhone} from "../accounts";
import {bindClaim, statusOf} from "./claims";
import {consume, countSince, record} from "./rate";
import {claimHash, newOtp, otpHash, sameHash} from "./secrets";
import {identityFor, openSession, refreshPhoneLinks, type PortalEnv} from "./session";
import {securitySetting} from "./settings";

/*
 * One-time codes by SMS (U-01, NF-05). The code goes out through the kernel `notify()` (channel sms,
 * template `portal.otp`), so it needs Communications; without it the code path is unavailable and the
 * claim-code-only path (when the organization allows it) still works. The answer to "send me a code" is
 * the same for a phone we know and one we do not (a challenge row exists either way; only a known phone
 * gets an SMS), every limit counts both alike, and a wrong guess, an expired code, a locked code and a
 * code for an unknown phone all answer `{ ok: false }`.
 *
 * The code is transactional, so it is not held back by marketing rules, but it still goes through
 * Communications' pipeline and so respects an SMS opt-out (STOP) and a placeholder number never gets one.
 * The code sits in the rendered message body in Communications until that module can redact it
 * (see modules/portal/CLAUDE.md, deferred).
 */

export const OTP_TEMPLATE = "portal.otp";

export const phoneInput = z.string().trim().min(3).max(32);
export const codeInput = z.string().trim().min(3).max(16);

/** The phone as 254-format digits, or BAD_REQUEST. A placeholder is as invalid as a typo: it never gets a code and never matches. */
export async function normalizePhone(env: Pick<PortalEnv, "tx">, raw: string): Promise<string> {
    const {locale} = (await readSetting(env.tx, regionalSetting)).value;
    const parsed = parsePhone(raw, callingCodeOf(locale));
    if (parsed.kind !== "valid") throw new TRPCError({code: "BAD_REQUEST", message: "Enter a valid mobile number"});
    return parsed.digits;
}

export async function smsAvailable(env: PortalEnv): Promise<boolean> {
    return (await env.entitlements()).includes("communications");
}

export interface OtpRequested {
    challengeId: string;
    expiresAt: Date;
    resendAfterSeconds: number;
}

/**
 * Starts a challenge for `phone` (already normalised). `claimCodeId` ties it to a claim redemption (the
 * phone then needs no customer match). Rate limited per phone, per address and per organization.
 */
export async function requestOtp(env: PortalEnv, args: {
    phone: string;
    ip: string | null;
    claimCodeId?: string | null
}): Promise<OtpRequested> {
    const {otp, limits} = await env.config(securitySetting);
    if (!(await smsAvailable(env))) {
        throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Codes by SMS are not available. Ask your utility for a claim code."
        });
    }
    const {tx, organizationId} = env;
    await consume(tx, organizationId, "otp_request", `phone:${args.phone}`, limits.otpPerPhone);
    if (args.ip) await consume(tx, organizationId, "otp_request", `ip:${args.ip}`, limits.otpPerAddress);
    await consume(tx, organizationId, "otp_request", "org", limits.otpPerOrganization);

    // One writer per phone: the pending-challenge index would otherwise turn a race into a 500.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`portal.otp:${organizationId}:${args.phone}`}, 0))`);
    const now = new Date();
    const [latest] = await tx.select().from(otpChallenge).where(eq(otpChallenge.phone, args.phone)).orderBy(desc(otpChallenge.createdAt)).limit(1);
    const resendAfterSeconds = otp.resendAfterSeconds;
    if (latest && latest.status === "pending" && latest.expiresAt > now && now.getTime() - latest.createdAt.getTime() < resendAfterSeconds * 1000 && (latest.claimCodeId ?? null) === (args.claimCodeId ?? null)) {
        return {challengeId: latest.id, expiresAt: latest.expiresAt, resendAfterSeconds};
    }
    await tx.update(otpChallenge).set({status: "superseded"}).where(and(eq(otpChallenge.phone, args.phone), eq(otpChallenge.status, "pending")));

    let deliverable = Boolean(args.claimCodeId);
    if (!deliverable) {
        const [identity] = await tx.select({status: customerIdentity.status}).from(customerIdentity).where(eq(customerIdentity.phone, args.phone));
        deliverable = identity ? identity.status === "active" : (await customersByPhone(tx, args.phone)).length > 0;
    }
    const id = randomUUID();
    const code = newOtp(otp.length);

    console.log("[portal.otp]", {
        id,
        phone: args.phone,
        code,
        deliverable,
        claimCodeId: args.claimCodeId ?? null,
    });

    const expiresAt = new Date(now.getTime() + otp.ttlMinutes * 60_000);
    const deliveryRef = deliverable ? `portal.otp:${id}` : null;
    await tx.insert(otpChallenge).values({
        id,
        organizationId,
        phone: args.phone,
        codeHash: otpHash(id, code),
        maxAttempts: otp.maxAttempts,
        deliverable,
        claimCodeId: args.claimCodeId ?? null,
        deliveryRef,
        expiresAt,
    });
    if (deliverable) {
        await env.notify({
            to: {phone: args.phone},
            channels: ["sms"],
            topic: OTP_TEMPLATE,
            title: "Portal sign-in code",
            template: OTP_TEMPLATE,
            data: {code, minutes: otp.ttlMinutes},
            dedupeKey: deliveryRef!,
        });
    }
    // No phone number and no code in the audit trail; whether anything was sent is staff-side information.
    await env.audit({
        action: "portal.otp_requested",
        subjectType: "otp_challenge",
        subjectId: id,
        after: {deliverable, claim: Boolean(args.claimCodeId)}
    });
    return {challengeId: id, expiresAt, resendAfterSeconds};
}

export type OtpVerified = { ok: true; token: string; expiresAt: Date } | { ok: false };

/**
 * Checks a code. Every refusal is `{ ok: false }` and counts against the address and the phone (it
 * cannot throw: a refusal's bookkeeping must commit). A right code is consumed at once, so it works
 * once. For a claim challenge the phone is bound to the claim's customer; otherwise the identity is
 * found or created and linked to every customer holding the phone.
 */
export async function verifyOtp(env: PortalEnv, args: {
    challengeId: string;
    code: string;
    ip: string | null
}): Promise<OtpVerified> {
    const {limits} = await env.config(securitySetting);
    const {tx, organizationId} = env;
    if (args.ip && (await countSince(tx, "otp_fail", `ip:${args.ip}`)) >= limits.failuresPerAddress) {
        throw new TRPCError({code: "TOO_MANY_REQUESTS", message: "Too many attempts. Try again later."});
    }
    const fail = async (phone: string | null): Promise<OtpVerified> => {
        if (args.ip) await record(tx, organizationId, "otp_fail", `ip:${args.ip}`);
        if (phone) await record(tx, organizationId, "otp_fail", `phone:${phone}`);
        return {ok: false};
    };

    const [row] = await tx.select().from(otpChallenge).where(eq(otpChallenge.id, args.challengeId)).for("update");
    if (!row) {
        otpHash(args.challengeId, args.code); // the same work as a real check
        return fail(null);
    }
    const now = new Date();
    if (row.status !== "pending" || row.expiresAt <= now) return fail(row.phone);
    if ((await countSince(tx, "otp_fail", `phone:${row.phone}`)) >= limits.failuresPerPhone) return fail(row.phone);

    const right = sameHash(otpHash(row.id, args.code), row.codeHash);
    if (!right || !row.deliverable) {
        const attempts = row.attempts + 1;
        await tx.update(otpChallenge).set({attempts, ...(attempts >= row.maxAttempts ? {status: "locked" as const} : {})}).where(eq(otpChallenge.id, row.id));
        return fail(row.phone);
    }

    const [identity] = await tx.select().from(customerIdentity).where(eq(customerIdentity.phone, row.phone));
    if (identity && identity.status !== "active") {
        await tx.update(otpChallenge).set({status: "locked"}).where(eq(otpChallenge.id, row.id));
        return fail(row.phone);
    }

    if (row.claimCodeId) {
        const [claim] = await tx.select().from(claimCode).where(eq(claimCode.id, row.claimCodeId)).for("update");
        if (!claim || claim.redeemedAt || claim.revokedAt || claim.expiresAt <= now) {
            await tx.update(otpChallenge).set({status: "locked"}).where(eq(otpChallenge.id, row.id));
            return fail(row.phone);
        }
        await tx.update(otpChallenge).set({
            status: "verified",
            consumedAt: now,
            attempts: row.attempts + 1
        }).where(eq(otpChallenge.id, row.id));
        return bindClaim(env, {claim, phone: row.phone, mode: "otp"});
    }

    await tx.update(otpChallenge).set({
        status: "verified",
        consumedAt: now,
        attempts: row.attempts + 1
    }).where(eq(otpChallenge.id, row.id));
    const person = identity ?? (await identityFor(env, row.phone));
    await refreshPhoneLinks(env, person.id, row.phone);
    const session = await openSession(env, person.id, "otp");
    return {ok: true, ...session};
}

export type ClaimStarted =
    | { status: "invalid" }
    | { status: "otp_sent"; challengeId: string; expiresAt: Date; resendAfterSeconds: number }
    | { status: "signed_in"; token: string; expiresAt: Date };

/**
 * The customer types the code and their phone. A wrong, used, revoked or expired code is `invalid`
 * (all alike, counted against the address and the phone; the count commits, so this returns instead of
 * throwing).
 */
export async function startClaim(env: PortalEnv, args: {
    code: string;
    phoneTyped: string;
    ip: string | null
}): Promise<ClaimStarted> {

    const {tx, organizationId} = env;
    const {limits, claim: policy} = await env.config(securitySetting);

    if (args.ip && (await countSince(tx, "claim_fail", `ip:${args.ip}`)) >= limits.failuresPerAddress) {
        throw new TRPCError({code: "TOO_MANY_REQUESTS", message: "Too many attempts. Try again later."});
    }

    const phone = await normalizePhone(env, args.phoneTyped);
    const invalid = async (): Promise<ClaimStarted> => {
        if (args.ip) await record(tx, organizationId, "claim_fail", `ip:${args.ip}`);
        await record(tx, organizationId, "claim_fail", `phone:${phone}`);
        return {status: "invalid"};

    };
    if ((await countSince(tx, "claim_fail", `phone:${phone}`)) >= limits.failuresPerPhone) return invalid();

    const [row] = await tx.select().from(claimCode).where(eq(claimCode.codeHash, claimHash(args.code))).for("update");
    if (!row || statusOf(row) !== "active") return invalid();
    const [person] = await tx.select({status: customerIdentity.status}).from(customerIdentity).where(eq(customerIdentity.phone, phone));
    if (person && person.status !== "active") return invalid();

    if (policy.requireOtp && (await smsAvailable(env))) {
        const challenge = await requestOtp(env, {phone, ip: args.ip, claimCodeId: row.id});
        return {status: "otp_sent", ...challenge};
    }
    const bound = await bindClaim(env, {claim: row, phone, mode: "code_only"});
    return bound.ok ? {status: "signed_in", token: bound.token, expiresAt: bound.expiresAt} : invalid();
}
