// Copy and helpers for the public landing page (U-04). Pure: no I/O, no @flowless/api.
// The page is static, so language is a route (/welcome, /welcome/sw), not a cookie or header.

export type LandingLang = "en" | "sw";

export const LANDING_PATH: Record<LandingLang, string> = { en: "/welcome", sw: "/welcome/sw" };

/** Organization codes are what staff type at sign-in (for example MAJISAFI). */
export const ORG_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

/** The portal sign-in path for an organization code, or null when the code is not plausible. */
export function portalHref(code: string): string | null {
  const trimmed = code.trim();
  return ORG_CODE_PATTERN.test(trimmed) ? `/portal/${encodeURIComponent(trimmed.toUpperCase())}` : null;
}

export type LandingCopy = {
  htmlLang: LandingLang;
  title: string;
  description: string;
  skipLink: string;
  brandLabel: string;
  languageNavLabel: string;
  languageLinks: { lang: LandingLang; label: string }[];
  heroHeading: string;
  heroText: string;
  heroCta: string;
  featuresHeading: string;
  features: { id: "pay" | "readings" | "complaints"; heading: string; text: string }[];
  stepsHeading: string;
  steps: string[];
  portalHeading: string;
  portalText: string;
  codeLabel: string;
  codeHint: string;
  codeError: string;
  codeSubmit: string;
  staffText: string;
  staffLink: string;
  footer: string;
};

const languageLinks: LandingCopy["languageLinks"] = [
  { lang: "en", label: "English" },
  { lang: "sw", label: "Kiswahili" },
];

const en: LandingCopy = {
  htmlLang: "en",
  title: "Flowless for water customers",
  description: "Pay your water bill, submit your meter reading and report a problem, from your phone.",
  skipLink: "Skip to main content",
  brandLabel: "Flowless",
  languageNavLabel: "Language",
  languageLinks,
  heroHeading: "Your water account, in your pocket",
  heroText:
    "Flowless is how your water utility serves you online. See what you owe, pay in seconds, send your meter reading and tell the utility when something is wrong.",
  heroCta: "Go to your utility's portal",
  featuresHeading: "What you can do",
  features: [
    { id: "pay", heading: "Pay your bill", text: "See your balance and past bills, then pay with M-Pesa on your phone. Your receipt arrives by SMS." },
    { id: "readings", heading: "Submit your reading", text: "Read your meter and send the number. No waiting for a visit, and the bill is based on what you read." },
    { id: "complaints", heading: "Report a problem", text: "A leak, no water, a wrong bill: tell the utility and follow what happens to your report." },
  ],
  stepsHeading: "How to start",
  steps: [
    "Ask your utility for its organization code, or find it on your bill.",
    "Enter the code below to open your utility's portal.",
    "Sign in with the details your utility gave you.",
  ],
  portalHeading: "Open your portal",
  portalText: "Each utility has its own portal. Type its organization code to continue.",
  codeLabel: "Organization code",
  codeHint: "Letters and numbers, for example MAJISAFI. It is not case sensitive.",
  codeError: "Enter 2 to 32 letters, numbers, hyphens or underscores.",
  codeSubmit: "Continue to sign in",
  staffText: "Work for a water utility?",
  staffLink: "Staff sign-in",
  footer: "Flowless, water utility software.",
};

const sw: LandingCopy = {
  htmlLang: "sw",
  title: "Flowless kwa wateja wa maji",
  description: "Lipa bili yako ya maji, tuma usomaji wa mita na ripoti tatizo, kupitia simu yako.",
  skipLink: "Ruka hadi maudhui makuu",
  brandLabel: "Flowless",
  languageNavLabel: "Lugha",
  languageLinks,
  heroHeading: "Akaunti yako ya maji, mfukoni mwako",
  heroText:
    "Flowless ndiyo njia ambayo kampuni yako ya maji inakuhudumia mtandaoni. Angalia deni lako, lipa kwa sekunde, tuma usomaji wa mita na uijulishe kampuni kunapokuwa na tatizo.",
  heroCta: "Nenda kwenye tovuti ya kampuni yako",
  featuresHeading: "Unachoweza kufanya",
  features: [
    { id: "pay", heading: "Lipa bili yako", text: "Angalia salio lako na bili za zamani, kisha lipa kwa M-Pesa kupitia simu yako. Risiti inakufikia kwa SMS." },
    { id: "readings", heading: "Tuma usomaji wako", text: "Soma mita yako na utume namba. Huhitaji kusubiri mtu aje, na bili inatokana na ulichosoma." },
    { id: "complaints", heading: "Ripoti tatizo", text: "Bomba linavuja, hakuna maji, bili si sahihi: iambie kampuni na ufuatilie hatua zinazochukuliwa." },
  ],
  stepsHeading: "Jinsi ya kuanza",
  steps: [
    "Omba kampuni yako msimbo wa shirika, au uutafute kwenye bili yako.",
    "Weka msimbo hapa chini ili kufungua tovuti ya kampuni yako.",
    "Ingia kwa maelezo uliyopewa na kampuni yako.",
  ],
  portalHeading: "Fungua tovuti yako",
  portalText: "Kila kampuni ina tovuti yake. Andika msimbo wa shirika ili kuendelea.",
  codeLabel: "Msimbo wa shirika",
  codeHint: "Herufi na namba, kwa mfano MAJISAFI. Herufi kubwa au ndogo zote zinakubalika.",
  codeError: "Weka herufi, namba, vistari au mistari chini, kuanzia 2 hadi 32.",
  codeSubmit: "Endelea kuingia",
  staffText: "Unafanya kazi katika kampuni ya maji?",
  staffLink: "Kuingia kwa wafanyakazi",
  footer: "Flowless, programu ya kampuni za maji.",
};

export const LANDING_COPY: Record<LandingLang, LandingCopy> = { en, sw };
