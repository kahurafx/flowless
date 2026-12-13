import {PORTAL_COOKIE, clientErrorMessage, clientIpOf, createCaller} from "@flowless/api";
import {cookies, headers} from "next/headers";
import {cache} from "react";
import {connection} from "next/server";
import {notFound, redirect} from "next/navigation";
import {getDb} from "@/server/db";
import {readableMessage} from "@/lib/error-message";
import {errorKind, type ErrorKind} from "@/lib/portal/errors";
import {PORTAL_TIME_ZONE, isLang, type Lang} from "@/lib/portal/format";
import {isOrgCode, portalPath} from "@/lib/portal/paths";

/*
 * The customer portal's server side. A customer is not a staff user: the session is the portal token in
 * the `flowless_portal` cookie, which only this module reads and writes, and the API is called in
 * process with `customerToken` set (never `session`). The cookie's path is `/portal/<orgCode>`, so a
 * token for one utility is never sent to another utility's portal pages.
 */

export const LANG_COOKIE = "flowless_lang";
const SESSION_SECONDS = 30 * 24 * 60 * 60;

export {isOrgCode, portalPath};

/** The chosen language (cookie), English by default. Reads cookies: call inside Suspense. */
export async function getLang(): Promise<Lang> {
    // Not memoized with React `cache`: a server action and the render that follows it see different cookie stores.
    const value = (await cookies()).get(LANG_COOKIE)?.value;
    return isLang(value) ? value : "en";
}

/** An in-process caller acting as the signed-in customer (or as nobody, for the sign-in calls). */
export async function portalApi() {
    // The API reads the clock (rate limits, expiry): this is request-time work, never part of a prerender.
    await connection();
    const [jar, requestHeaders] = await Promise.all([cookies(), headers()]);
    return createCaller({
        db: getDb(),
        session: null,
        source: "web",
        customerToken: jar.get(PORTAL_COOKIE)?.value ?? null,
        clientIp: clientIpOf(requestHeaders),
    });
}

export type PortalApi = Awaited<ReturnType<typeof portalApi>>;

/** Stores the session token: HttpOnly, SameSite=Lax, Secure outside development, scoped to this utility's pages. */
export async function setSessionCookie(orgCode: string, token: string, expiresAt: Date): Promise<void> {
    if (!isOrgCode(orgCode)) throw new Error("Bad organization code");
    (await cookies()).set(PORTAL_COOKIE, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV !== "development",
        sameSite: "lax",
        path: portalPath(orgCode),
        maxAge: Math.max(60, Math.min(SESSION_SECONDS, Math.floor((expiresAt.getTime() - Date.now()) / 1000))),
    });
}

export async function clearSessionCookie(orgCode: string): Promise<void> {
    (await cookies()).set(PORTAL_COOKIE, "", {
        httpOnly: true,
        secure: process.env.NODE_ENV !== "development",
        sameSite: "lax",
        path: portalPath(orgCode),
        maxAge: 0
    });
}

export type Loaded<T> = { ok: true; data: T } | { ok: false; kind: Exclude<ErrorKind, "unauthorized"> };

/**
 * Reads for a page. A missing or ended session sends the customer to sign in (through `session-ended`, which
 * clears the stale cookie); a module the utility has not licensed comes back as `{ ok: false, kind: "not_found" }`
 * for the page to explain; anything unexpected is thrown to the error boundary.
 */
export async function load<T>(orgCode: string, read: (api: PortalApi) => Promise<T>): Promise<Loaded<T>> {
    const api = await portalApi();
    try {
        return {ok: true, data: await read(api)};
    } catch (error) {
        const kind = errorKind(error);
        if (kind === "unauthorized") redirect(portalPath(orgCode, "/session-ended"));
        if (kind === "other") throw error;
        return {ok: false, kind};
    }
}

/** Like `load`, but a refusal of any kind is "not found" (a bill or payment id that is not the viewer's). */
export async function loadOrNotFound<T>(orgCode: string, read: (api: PortalApi) => Promise<T>): Promise<T> {
    const result = await load(orgCode, read);
    if (!result.ok) notFound();
    return result.data;
}

/** The organization's time zone for showing moments (NF-33); the fallback only when the portal's public read refuses. */
export async function portalTimeZone(orgCode: string): Promise<string> {
    const branding = await load(orgCode, (api) => api.portal.public.branding({orgCode}));
    return branding.ok ? branding.data.timeZone : PORTAL_TIME_ZONE;
}

/** Whether customers of this organization may preview and download PDFs (K-10, `kernel.documents`). Once per request. */
export const portalPdfEnabled = cache(async (orgCode: string): Promise<boolean> => {
    const branding = await load(orgCode, (api) => api.portal.public.branding({orgCode}));
    return branding.ok && branding.data.portalPdf;
});

export type ActionResult<T = null> = {
    error: string | null;
    fieldErrors?: Record<string, string>;
    kind?: ErrorKind;
    data?: T
};

/** What a server action returns for a refusal; unexpected errors are thrown. */
export function refusal(error: unknown): { kind: ErrorKind; message: string | null } {
    const kind = errorKind(error);
    if (kind === "other") throw error;
    const message = clientErrorMessage(error);
    return {kind, message: message ? readableMessage(message) : null};
}
