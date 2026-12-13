"use server";

import {COMPLAINT_STATUSES} from "@flowless/shared-types";
import {runAction} from "@/data/run-action";
import {brandingFromForm, type BrandingForm} from "@/lib/portal-view";

/*
 * Server actions for the staff Customer portal screens. The procedures check licence, `portal:manage`
 * and scope; a refusal comes back as the dialog's message. A claim code is returned once, to the
 * dialog that asked for it, and is never put in a URL, a log or the page's data.
 */

export async function saveBrandingAction(form: BrandingForm) {
    const built = brandingFromForm(form);
    if (!built.ok) return {error: built.problems.join(". ")} as const;
    return runAction((api) => api.portal.branding.set(built.value).then(() => null));
}

export async function issueClaimAction(input: { customerId: string; phoneUnreachable: boolean }) {
    return runAction((api) =>
        api.portal.claims.issue({
            customerId: input.customerId,
            reason: input.phoneUnreachable ? "phone_unreachable" : "no_phone"
        }).then((r) => ({id: r.id, code: r.code, expiresAt: r.expiresAt.toISOString()})),
    );
}

export const revokeClaimAction = async (claimId: string) => runAction((api) => api.portal.claims.revoke({claimId}).then(() => null));

export async function unlinkIdentityAction(input: { identityId: string; customerId: string; reason: string }) {
    if (input.reason.trim().length < 3) return {error: "Say why (at least a few words)"} as const;
    return runAction((api) => api.portal.identities.unlink({
        identityId: input.identityId,
        customerId: input.customerId,
        reason: input.reason.trim()
    }).then(() => null));
}

export async function setIdentityStatusAction(input: {
    identityId: string;
    status: "active" | "disabled";
    reason: string
}) {
    if (input.reason.trim().length < 3) return {error: "Say why (at least a few words)"} as const;
    return runAction((api) => api.portal.identities.setStatus({
        identityId: input.identityId,
        status: input.status,
        reason: input.reason.trim()
    }).then((r) => ({endedSessions: r.endedSessions})));
}

/* ---------- complaints ---------- */

export const assignComplaintAction = async (input: {
    id: string;
    userId: string | null
}) => runAction((api) => api.portal.complaintDesk.assign({id: input.id, userId: input.userId}).then(() => null));

export async function respondComplaintAction(input: { id: string; body: string; internal: boolean }) {
    if (input.body.trim().length < 3) return {error: "Write a few words first"} as const;
    return runAction((api) => api.portal.complaintDesk.respond({
        id: input.id,
        body: input.body.trim(),
        internal: input.internal
    }).then(() => null));
}

export async function moveComplaintAction(input: { id: string; status: string; body: string }) {
    const status = COMPLAINT_STATUSES.find((s) => s === input.status);
    if (!status) return {error: "Choose a status"} as const;
    if (status === "resolved" && input.body.trim().length < 3) return {error: "Tell the customer what was done"} as const;
    return runAction((api) => api.portal.complaintDesk.setStatus({
        id: input.id,
        status,
        body: input.body.trim()
    }).then(() => null));
}

/** Records that a dispute case carries this complaint on (Phase 10 D-04). The same link is added when a case is opened from the complaint. */
export async function linkComplaintCaseAction(input: { complaintId: string; ref: string }) {
    if (!input.ref.trim()) return {error: "Choose a dispute case"} as const;
    return runAction((api) => api.portal.complaintDesk.linkCase({
        complaintId: input.complaintId,
        kind: "dispute",
        ref: input.ref.trim()
    }).then((r) => ({linked: r.linked})));
}
