import { LANDING_PATH, portalHref, type LandingLang } from "@/lib/landing-content";

// No-JS target of the landing page's organization-code form. It only reads the query string:
// no cookies, headers, database or @flowless/api. A bad code goes back to the form.
export function GET(request: Request) {
  const url = new URL(request.url);
  const lang: LandingLang = url.searchParams.get("lang") === "sw" ? "sw" : "en";
  const target = portalHref(url.searchParams.get("orgCode") ?? "");
  return Response.redirect(new URL(target ?? `${LANDING_PATH[lang]}#portal`, url), 303);
}
