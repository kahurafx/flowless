/*
 * Organization colours for the customer portal (NF-42, WCAG 2.1 AA). Branding is whatever the utility
 * typed (`#rrggbb`), so it is never trusted: the brand colour is used only as a fill with text on
 * it, the text colour is computed, and a colour that cannot carry 4.5:1 text falls back to the
 * neutral portal colours. The accent is decoration only (a rule under the header) and must reach
 * 3:1 (non-text contrast) on both the light and the dark page, otherwise it is dropped.
 */

export const LIGHT_PAGE = "#f8fafc";
export const DARK_PAGE = "#020617";
export const NEUTRAL_BRAND = "#1e40af";
export const NEUTRAL_BRAND_TEXT = "#ffffff";

const HEX = /^#([0-9a-f]{6})$/i;

export function parseHex(value: string | null | undefined): [number, number, number] | null {
  const match = value ? HEX.exec(value.trim()) : null;
  if (!match) return null;
  const n = Number.parseInt(match[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** WCAG relative luminance. */
export function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.039_28 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two `#rrggbb` colours (1 to 21), or null when either is not a colour. */
export function contrastRatio(a: string, b: string): number | null {
  const x = parseHex(a);
  const y = parseHex(b);
  if (!x || !y) return null;
  const [light, dark] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

export interface PortalColors {
  /** Fill for the header band and primary buttons. */
  brand: string;
  /** Text and icons on the brand fill. */
  brandText: string;
  /** A decorative rule, or null. */
  accent: string | null;
  /** True when the organization's own brand colour is in use. */
  custom: boolean;
}

const bestText = (fill: string): string | null => {
  const white = contrastRatio(fill, "#ffffff") ?? 0;
  const black = contrastRatio(fill, "#000000") ?? 0;
  const best = white >= black ? "#ffffff" : "#000000";
  return Math.max(white, black) >= 4.5 ? best : null;
};

/** The colours to use for an organization's branding; never a pair that fails AA. */
export function portalColors(primary: string | null | undefined, accent: string | null | undefined): PortalColors {
  const brand = parseHex(primary) ? primary!.trim().toLowerCase() : null;
  const text = brand ? bestText(brand) : null;
  const accentColor = parseHex(accent) ? accent!.trim().toLowerCase() : null;
  const accentOk = accentColor !== null && (contrastRatio(accentColor, LIGHT_PAGE) ?? 0) >= 3 && (contrastRatio(accentColor, DARK_PAGE) ?? 0) >= 3;
  return {
    brand: brand && text ? brand : NEUTRAL_BRAND,
    brandText: brand && text ? text : NEUTRAL_BRAND_TEXT,
    accent: accentOk ? accentColor : null,
    custom: Boolean(brand && text),
  };
}
