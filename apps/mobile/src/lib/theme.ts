import { Platform, useColorScheme } from "react-native";

/**
 * Design tokens: `apps/web/src/app/globals.css` converted from OKLCH to sRGB hex (neutral greys,
 * brand blue #2563EB family, radius 0.45rem). `theme.test.ts` reads the CSS, converts it again and
 * fails when a value here drifts, and checks NF-42 contrast (text 4.5:1, input borders 3:1) on the
 * hex values the phone really paints. Change the CSS first, then update this file to match.
 * The `*Soft` fills are derived (status colour over the card, 6% in light, 16% in dark).
 */
export type Palette = {
  background: string;
  foreground: string;
  card: string;
  popover: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  /** Text on a destructive fill (derived, not a web token). */
  destructiveForeground: string;
  border: string;
  input: string;
  ring: string;
  success: string;
  warning: string;
  info: string;
  highlight: string;
  highlightForeground: string;
  /** Soft fills behind status text, derived from the status colours. */
  successSoft: string;
  warningSoft: string;
  infoSoft: string;
  destructiveSoft: string;
};

export const LIGHT: Palette = {
  background: "#FAFAFA",
  foreground: "#0A0A0A",
  card: "#FFFFFF",
  popover: "#FFFFFF",
  primary: "#155DFC",
  primaryForeground: "#FFFFFF",
  secondary: "#F0F0F0",
  secondaryForeground: "#171717",
  muted: "#F2F2F2",
  mutedForeground: "#555555",
  accent: "#ECF2FB",
  accentForeground: "#192F65",
  destructive: "#D2161C",
  destructiveForeground: "#FFFFFF",
  border: "#E5E5E5",
  input: "#868686",
  ring: "#155DFC",
  success: "#15803D",
  warning: "#B45307",
  info: "#2563EB",
  highlight: "#D97708",
  highlightForeground: "#0A0A0A",
  successSoft: "#F1F7F3",
  warningSoft: "#FBF5F0",
  infoSoft: "#F2F6FE",
  destructiveSoft: "#FCF1F1",
};

export const DARK: Palette = {
  background: "#0A0A0A",
  foreground: "#FAFAFA",
  card: "#171717",
  popover: "#1E1E1E",
  primary: "#51A2FF",
  primaryForeground: "#171717",
  secondary: "#262626",
  secondaryForeground: "#FAFAFA",
  muted: "#262626",
  mutedForeground: "#A1A1A1",
  accent: "#1F2A3E",
  accentForeground: "#DBEAFE",
  destructive: "#F87171",
  destructiveForeground: "#0A0A0A",
  border: "#2C2C2C",
  input: "#7A7A7A",
  ring: "#51A2FF",
  success: "#4ADE80",
  warning: "#FBBF25",
  info: "#51A2FF",
  highlight: "#F59E09",
  highlightForeground: "#0A0A0A",
  successSoft: "#1F3728",
  warningSoft: "#3B3219",
  infoSoft: "#202D3C",
  destructiveSoft: "#3B2525",
};

/** Colours for the current appearance, and whether it is dark (for the map style and icons). */
export function useTheme() {
  const dark = useColorScheme() === "dark";
  return { dark, c: dark ? DARK : LIGHT };
}

/**
 * Poppins is embedded as one family by the expo-font plugin in app.json, so `fontWeight` picks the
 * file (400, 500, 600, 700). Android below 9 only has regular and bold. Rebuild the dev client after
 * changing the font files.
 */
export const FONT = "Poppins";

/**
 * Figures (readings, money, counts): Poppins digits are proportional, so a column of numbers
 * would wobble. Use the platform monospace with tabular figures. Pass through `Text mono`.
 */
export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

/** The tailwind scale the web uses. 16 is body; labels over data are 11 with positive tracking. */
export const type = {
  caption: { fontSize: 12, lineHeight: 16 },
  small: { fontSize: 14, lineHeight: 20 },
  body: { fontSize: 16, lineHeight: 24 },
  lead: { fontSize: 18, lineHeight: 26 },
  title: { fontSize: 20, lineHeight: 26, fontWeight: "600" as const, letterSpacing: -0.28 },
  heading: { fontSize: 24, lineHeight: 30, fontWeight: "700" as const, letterSpacing: -0.5 },
  label: { fontSize: 11, lineHeight: 14, fontWeight: "600" as const, letterSpacing: 0.44, textTransform: "uppercase" as const },
} as const;

/** Radius scale from the web's --radius (0.45rem, about 7). Same multipliers as globals.css. */
const RADIUS = 7;
export const radius = {
  sm: Math.round(RADIUS * 0.6),
  md: Math.round(RADIUS * 0.8),
  lg: RADIUS,
  xl: Math.round(RADIUS * 1.4),
  "2xl": Math.round(RADIUS * 1.8),
  "3xl": Math.round(RADIUS * 2.2),
  full: 999,
} as const;

/** Four-point spacing. */
export const space = (n: number) => n * 4;

/** Minimum touch target, in points (Apple HIG). */
export const TOUCH = 44;

/** Clearance a scroll view on a tab leaves at the bottom for the floating tab bar. */
export const TAB_SPACE = 104;
