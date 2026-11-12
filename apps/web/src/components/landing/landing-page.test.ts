import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LANDING_COPY, ORG_CODE_PATTERN, portalHref } from "@/lib/landing-content";
import { GET } from "@/app/welcome/portal/route";
import { LandingPage } from "./landing-page";

const src = join(__dirname, "..", "..");
const landingFiles = [
  "components/landing/landing-page.tsx",
  "lib/landing-content.ts",
  "app/welcome/page.tsx",
  "app/welcome/sw/page.tsx",
  "app/welcome/portal/route.ts",
];

describe("landing page stays static and independent (U-04)", () => {
  it.each(landingFiles)("%s imports no API, database, session or request-time API", (file) => {
    // Comments may name the banned modules; only code counts.
    const text = readFileSync(join(src, file), "utf8").replace(/\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    for (const banned of ["@flowless/", "@/server", "@/data", "next/headers", "cookies(", "headers(", "use client"]) {
      expect(text, `${file} must not contain ${banned}`).not.toContain(banned);
    }
  });

  it("adds only welcome routes, so / and the proxy-guarded paths are untouched", () => {
    expect(readdirSync(join(src, "app/welcome")).sort()).toEqual(["page.tsx", "portal", "sw"]);
  });
});

describe("portalHref", () => {
  it("builds /portal/<CODE> from a plausible code", () => {
    expect(portalHref(" majisafi ")).toBe("/portal/MAJISAFI");
    expect(portalHref("ab-1_x")).toBe("/portal/AB-1_X");
  });
  it("rejects empty, short, long and unsafe codes", () => {
    for (const bad of ["", " ", "a", "../x", "a/b", "a b", "x".repeat(33), "-ab", "%2e%2e"]) expect(portalHref(bad)).toBeNull();
  });
  it("gives the browser the same rule natively", () => {
    const html = renderToStaticMarkup(createElement(LandingPage, { lang: "en" }));
    expect(html).toContain(`pattern="${ORG_CODE_PATTERN.source.slice(1, -1)}"`);
  });
});

describe("no-JS form target", () => {
  const call = (qs: string) => GET(new Request(`http://localhost/welcome/portal${qs}`));
  it("redirects a good code to its portal sign-in", () => {
    const res = call("?orgCode=majisafi&lang=en");
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe("/portal/MAJISAFI");
  });
  it("sends a bad code back to the form in the same language", () => {
    expect(new URL(call("?orgCode=a/b&lang=sw").headers.get("location") ?? "").pathname).toBe("/welcome/sw");
    expect(new URL(call("").headers.get("location") ?? "").pathname).toBe("/welcome");
  });
});

describe.each(["en", "sw"] as const)("landing page structure (%s, NF-42)", (lang) => {
  const html = renderToStaticMarkup(createElement(LandingPage, { lang }));
  const t = LANDING_COPY[lang];

  it("declares its language and has banner, main, nav and contentinfo landmarks", () => {
    expect(html).toContain(`lang="${lang}"`);
    for (const tag of ["<header", "<main", "<nav", "<footer"]) expect(html).toContain(tag);
    expect(html).toContain('<main id="main"');
  });

  it("starts with a skip link to the main landmark", () => {
    expect(html.indexOf('href="#main"')).toBeGreaterThan(-1);
    expect(html.indexOf('href="#main"')).toBeLessThan(html.indexOf("<header"));
    expect(html).toContain(t.skipLink);
  });

  it("has one h1 and no skipped heading levels", () => {
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    const levels = [...html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    levels.forEach((l, i) => expect(l - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1));
  });

  it("labels every region and the form control", () => {
    expect(html.match(/<section[^>]*aria-labelledby="/g)).toHaveLength(4);
    for (const id of ["hero-heading", "features-heading", "steps-heading", "portal-heading"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('for="orgCode"');
    expect(html).toContain('id="orgCode"');
    expect(html).toContain('aria-describedby="orgCode-hint"');
    expect(html).toContain('aria-current="page"');
  });

  it("submits the organization code with a plain GET form (works without JS)", () => {
    expect(html).toContain('action="/welcome/portal"');
    expect(html).toContain('method="get"');
    expect(html).toContain("required");
    expect(html).toContain(`name="lang" value="${lang}"`);
  });

  it("links to both languages and staff sign-in, with 44px targets", () => {
    expect(html).toContain('href="/welcome"');
    expect(html).toContain('href="/welcome/sw"');
    expect(html).toContain('href="/sign-in"');
    expect(html).toContain("min-h-11");
  });

  it("has no motion, and links are underlined, not colour alone", () => {
    expect(html).not.toMatch(/animate-|transition|autoplay/);
    expect(html).toContain("underline");
  });
});

describe("copy", () => {
  it("has the same features and step count in both languages", () => {
    expect(LANDING_COPY.sw.features.map((f) => f.id)).toEqual(LANDING_COPY.en.features.map((f) => f.id));
    expect(LANDING_COPY.sw.steps).toHaveLength(LANDING_COPY.en.steps.length);
  });
});
