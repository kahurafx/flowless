import {claimCode, identityCustomer} from "@flowless/db/schema/portal";
import {TRPCError} from "@trpc/server";
import {and, desc, eq, isNull} from "drizzle-orm";
import {readSetting} from "../../kernel/config-store";
import type {UserActionEnv} from "../../kernel/action-env";
import {customerPhoneState} from "../accounts";
import {claimHash, newClaimCode, showClaimCode} from "./secrets";
import {identityFor, openSession, refreshPhoneLinks, type PortalEnv} from "./session";
import {securitySetting} from "./settings";

/*
 * Claim codes (U-01 fallback). A customer whose phone is missing, a placeholder or out of reach cannot
 * receive a one-time code, so staff issue a single-use, short-lived code (printed on a bill or handed
 * over at the counter). Redeeming it binds the phone the customer types to that customer:
 *  - with Communications licensed and `claim.requireOtp` on, a one-time code to that phone is still
 *    required (the phone is real, so prove it is theirs): `startClaim` answers `otp_sent` and the
 *    ordinary verify finishes the bind;
 *  - otherwise the code alone binds the phone (the code is the proof; it is single use, expires, is rate
 *    limited and the bind is audited).
 * Only the keyed hash of a code is stored; staff see the code once, when it is issued. A phone can end up
 * linked to several customers.
 */

export type ClaimStatus = "active" | "redeemed" | "expired" | "revoked";
export const statusOf = (c: typeof claimCode.$inferSelect, now = new Date()): ClaimStatus =>
    c.redeemedAt ? "redeemed" : c.revokedAt ? "revoked" : c.expiresAt <= now ? "expired" : "active";

export const CLAIM_REASONS = ["no_phone", "phone_unreachable"] as const;

/**
 * Staff issue a code for a customer. A customer with a usable phone is refused unless staff say the
 * phone is out of reach (a lost SIM): otherwise they can already sign in with it. Earlier unused codes
 * for the customer are revoked, so at most one is live.
 */
export async function issueClaim(env: UserActionEnv, args: {
    customerId: string;
    reason: (typeof CLAIM_REASONS)[number];
    ttlHours?: number | undefined
}) {

    const state = await customerPhoneState(env.tx, args.customerId);
    if (!state) throw new TRPCError({code: "NOT_FOUND", message: "Customer not found"});
    if (state.hasUsablePhone && args.reason === "no_phone") {
        throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This customer has a phone number on file and can sign in with it. If they cannot receive messages on it, say the phone is unreachable."
        });
    }
    const {claim} = await readSetting(env.tx, securitySetting).then((v) => v.value);
    const hours = Math.min(args.ttlHours ?? claim.ttlHours, 24 * 30);
    const now = new Date();
    const revoked = await env.tx
        .update(claimCode)
        .set({revokedAt: now, revokedByUserId: env.actor.userId})
        .where(and(eq(claimCode.customerId, args.customerId), isNull(claimCode.redeemedAt), isNull(claimCode.revokedAt)))
        .returning({id: claimCode.id});

    const code = newClaimCode();
    console.log("Claim code:", code)

    const [row] = await env.tx
        .insert(claimCode)
        .values({
            organizationId: env.organizationId,
            customerId: args.customerId,
            codeHash: claimHash(code),
            reason: args.reason,
            expiresAt: new Date(now.getTime() + hours * 3_600_000),
            createdByUserId: env.actor.userId
        })
        .returning();

    await env.audit({
        action: "portal.claim_issue",
        subjectType: "claim_code",
        subjectId: row!.id,
        after: {
            customerId: args.customerId,
            reason: args.reason,
            expiresAt: row!.expiresAt.toISOString(),
            supersededClaimIds: revoked.map((r) => r.id)
        },
    });
    return {id: row!.id, code: showClaimCode(code), expiresAt: row!.expiresAt, reason: args.reason};
}

export async function listClaims(env: Pick<PortalEnv, "tx">, customerId: string) {
    const rows = await env.tx.select().from(claimCode).where(eq(claimCode.customerId, customerId)).orderBy(desc(claimCode.createdAt)).limit(50);
    return rows.map((c) => ({
        id: c.id,
        customerId: c.customerId,
        reason: c.reason,
        status: statusOf(c),
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        redeemedAt: c.redeemedAt,
        revokedAt: c.revokedAt
    }));
}

export async function revokeClaim(env: UserActionEnv, claimId: string) {
    const [row] = await env.tx.select().from(claimCode).where(eq(claimCode.id, claimId)).for("update");
    if (!row) throw new TRPCError({code: "NOT_FOUND", message: "Claim code not found"});
    if (statusOf(row) !== "active") throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `That claim code is already ${statusOf(row)}`
    });
    await env.tx.update(claimCode).set({
        revokedAt: new Date(),
        revokedByUserId: env.actor.userId
    }).where(eq(claimCode.id, claimId));
    await env.audit({
        action: "portal.claim_revoke",
        subjectType: "claim_code",
        subjectId: claimId,
        after: {customerId: row.customerId}
    });
}

/** Binds `phone` to the claim's customer, marks the code used and opens a session. `claim` must be a locked, unused, unexpired row. */
export async function bindClaim(env: PortalEnv, args: {
    claim: typeof claimCode.$inferSelect;
    phone: string;
    mode: "otp" | "code_only"
}): Promise<{ ok: true; token: string; expiresAt: Date } | { ok: false }> {
    const person = await identityFor(env, args.phone);
    if (person.status !== "active") return {ok: false};
    const [active] = await env.tx
        .select({id: identityCustomer.id})
        .from(identityCustomer)
        .where(and(eq(identityCustomer.identityId, person.id), eq(identityCustomer.customerId, args.claim.customerId), isNull(identityCustomer.unlinkedAt)));
    if (!active) {
        await env.tx.insert(identityCustomer).values({
            organizationId: env.organizationId,
            identityId: person.id,
            customerId: args.claim.customerId,
            via: "claim_code",
            claimCodeId: args.claim.id
        });
    }
    await env.tx.update(claimCode).set({
        redeemedAt: new Date(),
        redeemedByIdentityId: person.id
    }).where(eq(claimCode.id, args.claim.id));
    await env.audit({
        action: "portal.claim_redeemed",
        subjectType: "claim_code",
        subjectId: args.claim.id,
        after: {customerId: args.claim.customerId, identityId: person.id, mode: args.mode}
    });
    await refreshPhoneLinks(env, person.id, args.phone);
    const session = await openSession(env, person.id, "claim_code");
    return {ok: true, ...session};
}
