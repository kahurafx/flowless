import { clearSessionCookie, isOrgCode, portalPath } from "@/data/portal/session";

/**
 * Where a request lands when the portal session is missing, expired or revoked: the stale cookie is cleared
 * (a page cannot do that) and the customer goes to sign in. A relative `Location` keeps the redirect on
 * whatever host the customer used, even behind a proxy.
 */
export async function GET(_: Request, { params }: RouteContext<"/portal/[orgCode]/session-ended">) {
  const { orgCode } = await params;
  if (!isOrgCode(orgCode)) return new Response(null, { status: 404 });
  await clearSessionCookie(orgCode);
  return new Response(null, { status: 303, headers: { Location: portalPath(orgCode, "/sign-in"), "Cache-Control": "private, no-store" } });
}
