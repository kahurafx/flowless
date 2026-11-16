import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// theme.ts imports react-native for the hook; stub it so the pure palette loads in Node.
import { vi } from "vitest";
vi.mock("react-native", () => ({ Platform: { select: (o: Record<string, string>) => o.default }, useColorScheme: () => "light" }));
const { LIGHT, DARK } = await import("./theme");
type Palette = typeof LIGHT;

// NF-42 (WCAG 2.1 AA) on the hex the phone paints, and a drift guard against the web's globals.css.
const css = readFileSync(join(__dirname, "../../../web/src/app/globals.css"), "utf8");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*(oklch\([^)]*\))/g)) out[m[1]!] = m[2]!;
  return out;
}
const light = block(":root");
const dark = { ...light, ...block(".dark") };

type Rgb = [number, number, number];
const enc = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
const toHex = (r: Rgb) => "#" + r.map((x) => Math.round(enc(x) * 255).toString(16).padStart(2, "0")).join("").toUpperCase();

function linear(value: string): { rgb: Rgb; alpha: number } {
  const m = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+)%)?\)/.exec(value)!;
  const [L, C, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s].map((v) => Math.min(1, Math.max(0, v))) as Rgb;
  return { rgb, alpha: m[4] ? Number(m[4]) / 100 : 1 };
}

/** The CSS token as hex; a translucent one is blended with the background in sRGB, as a browser does. */
function cssHex(theme: Record<string, string>, name: string): string {
  const { rgb, alpha } = linear(theme[name]!);
  if (alpha === 1) return toHex(rgb);
  const bg = linear(theme.background!).rgb.map(enc);
  return "#" + rgb.map((v, i) => Math.round((enc(v) * alpha + bg[i]! * (1 - alpha)) * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
}

const camel = (k: string) => k.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const MIRRORED = ["background", "foreground", "card", "popover", "primary", "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground", "accent", "accent-foreground", "destructive", "border", "input", "ring", "success", "warning", "info", "highlight", "highlight-foreground"];

function lum(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

const textPairs: [keyof Palette, keyof Palette][] = [
  ["foreground", "background"], ["foreground", "card"], ["foreground", "popover"],
  ["primaryForeground", "primary"], ["secondaryForeground", "secondary"], ["accentForeground", "accent"],
  ["mutedForeground", "background"], ["mutedForeground", "card"], ["mutedForeground", "muted"],
  ["primary", "background"], ["primary", "card"], ["primary", "accent"],
  ["destructive", "background"], ["destructive", "card"], ["destructiveForeground", "destructive"],
  ["success", "card"], ["warning", "card"], ["info", "card"], ["highlightForeground", "highlight"],
  ["success", "successSoft"], ["warning", "warningSoft"], ["info", "infoSoft"], ["destructive", "destructiveSoft"],
];

describe.each([["light", LIGHT, light], ["dark", DARK, dark]] as const)("%s palette", (_n, palette, tokens) => {
  it.each(MIRRORED)("%s matches globals.css", (k) => {
    expect(palette[camel(k) as keyof Palette]).toBe(cssHex(tokens, k));
  });
  it.each(textPairs)("%s on %s is at least 4.5:1", (fg, bg) => {
    expect(ratio(palette[fg], palette[bg])).toBeGreaterThanOrEqual(4.5);
  });
  it.each(["background", "card", "popover"] as const)("input border on %s is at least 3:1", (bg) => {
    expect(ratio(palette.input, palette[bg])).toBeGreaterThanOrEqual(3);
  });
  it("focus ring on background is at least 3:1", () => {
    expect(ratio(palette.ring, palette.background)).toBeGreaterThanOrEqual(3);
  });
});
