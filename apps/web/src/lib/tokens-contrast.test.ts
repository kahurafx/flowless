import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// NF-42 (WCAG 2.1 AA): reads the real globals.css so the tokens cannot drift from the guarantee.
const css = readFileSync(join(__dirname, "../app/globals.css"), "utf8");

type Rgb = [number, number, number];

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*(oklch\([^)]*\))/g)) out[m[1]!] = m[2]!;
  return out;
}

const light = block(":root");
const dark = { ...light, ...block(".dark") };

function srgb(value: string): Rgb {
  const m = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+)%)?\)/.exec(value);
  if (!m) throw new Error(`unparsable colour ${value}`);
  const [L, C, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin: Rgb = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ];
  return lin.map((v) => Math.min(1, Math.max(0, v))) as Rgb;
}

function luminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

/** Composite a translucent token (e.g. a 14% white border) over a backdrop before measuring. */
function resolve(theme: Record<string, string>, name: string, over?: string): Rgb {
  const value = theme[name]!;
  const alpha = /\/ ([\d.]+)%/.exec(value);
  const fg = srgb(value.replace(/ \/ [\d.]+%/, ""));
  if (!alpha || !over) return fg;
  const k = Number(alpha[1]) / 100;
  const bg = resolve(theme, over);
  return fg.map((v, i) => v * k + bg[i]! * (1 - k)) as Rgb;
}

function ratio(theme: Record<string, string>, fg: string, bg: string): number {
  const [a, b] = [luminance(resolve(theme, fg, bg)), luminance(resolve(theme, bg))];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// [foreground token, background token]
const textPairs: [string, string][] = [
  ["foreground", "background"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["muted-foreground", "background"],
  ["muted-foreground", "card"],
  ["muted-foreground", "muted"],
  ["primary", "background"],
  ["primary", "card"],
  ["primary", "accent"],
  ["primary", "muted"],
  ["destructive", "muted"],
  ["destructive", "background"],
  ["destructive", "card"],
  ["success", "card"],
  ["warning", "card"],
  ["info", "card"],
  ["highlight-foreground", "highlight"],
  ["sidebar-foreground", "sidebar"],
  ["sidebar-accent-foreground", "sidebar-accent"],
  ["sidebar-primary-foreground", "sidebar-primary"],
  ["muted-foreground", "sidebar"],
];

// `CONTRAST_TABLE=1 pnpm test tokens-contrast` prints every measured ratio.
it.runIf(process.env.CONTRAST_TABLE)("prints the contrast table", () => {
  const rows: string[] = [];
  for (const [n, t] of [["light", light], ["dark", dark]] as const) {
    for (const [f, b] of textPairs) rows.push(`${n} ${f}/${b} ${ratio(t, f, b).toFixed(2)}`);
    for (const b of ["background", "card", "popover"]) rows.push(`${n} input/${b} ${ratio(t, "input", b).toFixed(2)}`);
    rows.push(`${n} ring/background ${ratio(t, "ring", "background").toFixed(2)}`);
  }
  process.stderr.write(rows.join("\n") + "\n");
});

describe.each([
  ["light", light],
  ["dark", dark],
])("%s theme contrast (NF-42)", (_name, theme) => {
  it.each(textPairs)("%s on %s is at least 4.5:1", (fg, bg) => {
    expect(ratio(theme, fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["background", "card", "popover"])("input border on %s is at least 3:1", (bg) => {
    expect(ratio(theme, "input", bg)).toBeGreaterThanOrEqual(3);
  });

  it("focus ring on background is at least 3:1", () => {
    expect(ratio(theme, "ring", "background")).toBeGreaterThanOrEqual(3);
  });
});
