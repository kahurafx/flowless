"use server";

import {redirect} from "next/navigation";
import {getLang, isOrgCode, portalApi, portalPath, setSessionCookie} from "@/data/portal/session";
import {errorKind} from "@/lib/portal/errors";
import {cleanPhone, phoneLooksUsable} from "@/lib/portal/format";
import {translator, type Translate} from "@/lib/portal/i18n";
import {START_STATE, type SignInState} from "./sign-in-state";

/*
 * Sign-in server actions. Every answer to "send me a code" is the same whether or not the phone is
 * known (the API sees to that); errors say only what the customer can act on. The token is never sent
 * to the browser: it goes straight into the HttpOnly cookie. Actions are CSRF-safe by Next's origin
 * check and by the cookie being SameSite=Lax.
 */

const text = (form: FormData, name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
};

function failure(tr: Translate, error: unknown): string {
    switch (errorKind(error)) {
        case "rate_limited":
            return tr("signin.rateLimited");
        case "unavailable":
            return tr("signin.smsUnavailable");
        case "not_found":
            return tr("signin.orgMissing");
        case "invalid":
            return tr("signin.badPhone");
        default:
            throw error;
    }
}

/** One action for the whole form: `intent` is `request` (send or resend a code) or `verify`. */
export async function signInAction(_: SignInState, form: FormData): Promise<SignInState> {

    const orgCode = text(form, "orgCode");
    const lang = await getLang();
    const tr = translator(lang);

    if (!isOrgCode(orgCode)) return {...START_STATE, error: tr("signin.orgMissing")};

    const api = await portalApi();
    const intent = text(form, "intent");
    const phoneText = text(form, "phone");
    const claimCode = text(form, "claimCode").trim();
    const claimMode = text(form, "mode") === "claim";
    const base: SignInState = {...START_STATE, phone: phoneText, claimCode};

    if (intent === "verify") {
        const code = text(form, "code").replace(/\s/g, "");
        const challengeId = text(form, "challengeId");
        const sent: SignInState = {
            ...base,
            step: "code",
            challengeId,
            resendAt: Number(text(form, "resendAt")) || null
        };
        if (!/^\d{6}$/.test(code)) return {...sent, fields: {code: tr("signin.badCode")}};
        let verified: Awaited<ReturnType<typeof api.portal.public.otpVerify>>;
        try {
            verified = await api.portal.public.otpVerify({orgCode, challengeId, code});
        } catch (error) {
            return {...sent, error: failure(tr, error)};
        }
        if (!verified.ok) return {...sent, error: tr("signin.wrongCode")};
        await setSessionCookie(orgCode, verified.token, verified.expiresAt);
        redirect(portalPath(orgCode));
    }

    // intent === "request"
    if (!phoneLooksUsable(phoneText)) return {...base, fields: {phone: tr("signin.badPhone")}};

    const phone = cleanPhone(phoneText);
    if (claimMode && !claimCode) return {...base, fields: {claim: tr("claim.invalid")}};
    try {
        if (claimMode) {
            const started = await api.portal.public.claimStart({orgCode, code: claimCode, phone});
            if (started.status === "invalid") return {...base, error: tr("claim.invalid")};
            if (started.status === "signed_in") {
                await setSessionCookie(orgCode, started.token, started.expiresAt);
                redirect(portalPath(orgCode));
            }
            return {
                ...base,
                step: "code",
                challengeId: started.challengeId,
                resendAt: Date.now() + started.resendAfterSeconds * 1000,
                notice: tr("claim.codeSent")
            };
        }
        const requested = await api.portal.public.otpRequest({orgCode, phone});
        return {
            ...base,
            step: "code",
            challengeId: requested.challengeId,
            resendAt: Date.now() + requested.resendAfterSeconds * 1000,
            notice: tr("signin.sent")
        };
    } catch (error) {
        // redirect() above throws a control-flow error that must pass through.
        if (error && typeof error === "object" && "digest" in error && String((error as {
            digest: unknown
        }).digest).startsWith("NEXT_REDIRECT")) throw error;
        return {...base, error: failure(tr, error)};
    }
}
