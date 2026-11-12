import { NextResponse, type NextRequest } from "next/server";

/*
 * Customer portal guard (Next 16 `proxy`, the renamed middleware). It runs for /portal pages only and
 * does no database work: a request without a portal cookie for any page but sign-in, claim and
 * session-ended goes to that utility's sign-in. Whether the token is still good is decided by the
 * page's first API call, which redirects through `session-ended` (that route clears the cookie), so
 * a stale cookie can never loop. The cookie is also path-scoped to /portal/<orgCode>.
 */

const PUBLIC = new Set(["sign-in", "claim", "session-ended", "language"]);

export function proxy(request: NextRequest) {
  const [, , orgCode, first] = request.nextUrl.pathname.split("/");
  if (!orgCode) return NextResponse.next();
  if (first && PUBLIC.has(first)) return NextResponse.next();
  if (request.cookies.has("flowless_portal")) return NextResponse.next();
  // Server actions post to the page's own URL: let those through, the action itself requires a session.
  if (request.method !== "GET" && request.method !== "HEAD") return NextResponse.next();
  const target = request.nextUrl.clone();
  target.pathname = `/portal/${orgCode}/sign-in`;
  target.search = "";
  return NextResponse.redirect(target);
}

export const config = { matcher: "/portal/:path*" };
