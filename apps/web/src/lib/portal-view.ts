import { COMPLAINT_STATUSES, type ComplaintStatus } from "@flowless/shared-types";
import type { Tone } from "./payments-view";

/*
 * The pure part of the staff-side Customer portal and reading-disagreement screens (U-01, M-03,
 * M-11): labels, tones, the branding form with its contrast check, complaint moves, the walking
 * order helpers and the complaint category form. No I/O; the API stays the authority and
 * validates again.
 */

/* ---------- branding and contrast ---------- */

export interface BrandingForm {
  displayName: string;
  logoUrl: string;
  primaryColor: string;
  accentColor: string;
  supportPhone: string;
  supportEmail: string;
  termsText: string;
}

export const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/;

interface BrandingStored {
  displayName: string;
  logoUrl: string | null;
  primaryColor: string | null;
  accentColor: string | null;
  supportPhone: string | null;
  supportEmail: string | null;
  termsText: string | null;
}

export const brandingToForm = (b: BrandingStored): BrandingForm => ({
  displayName: b.displayName,
  logoUrl: b.logoUrl ?? "",
  primaryColor: b.primaryColor ?? "",
  accentColor: b.accentColor ?? "",
  supportPhone: b.supportPhone ?? "",
  supportEmail: b.supportEmail ?? "",
  termsText: b.termsText ?? "",
});

export type BrandingResult = { ok: true; value: BrandingStored } | { ok: false; problems: string[] };

const nullable = (s: string) => (s.trim() === "" ? null : s.trim());

/** The branding to store from the form's text, or what is wrong (the API checks the same rules again). */
export function brandingFromForm(form: BrandingForm): BrandingResult {
  const problems: string[] = [];
  const displayName = form.displayName.trim();
  if (!displayName) problems.push("Give the portal a display name");
  else if (displayName.length > 80) problems.push("The display name is at most 80 characters");
  const logoUrl = nullable(form.logoUrl);
  if (logoUrl !== null && !logoUrl.startsWith("https://")) problems.push("The logo must be an https address");
  for (const [label, text] of [["Main colour", form.primaryColor], ["Accent colour", form.accentColor]] as const) {
    if (text.trim() !== "" && !HEX_COLOUR.test(text.trim())) problems.push(`${label}: use a colour like #0a6ebd`);
  }
  const supportEmail = nullable(form.supportEmail);
  if (supportEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)) problems.push("The support email does not look like an email address");
  if (form.termsText.length > 10_000) problems.push("The terms are at most 10,000 characters");
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    value: {
      displayName,
      logoUrl,
      primaryColor: nullable(form.primaryColor)?.toLowerCase() ?? null,
      accentColor: nullable(form.accentColor)?.toLowerCase() ?? null,
      supportPhone: nullable(form.supportPhone),
      supportEmail,
      termsText: nullable(form.termsText),
    },
  };
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a `#rrggbb` colour. */
export function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio of two `#rrggbb` colours, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export const MIN_CONTRAST = 4.5;

export interface ContrastCheck {
  label: string;
  colour: string;
  ratio: number;
  ok: boolean;
}

/**
 * The portal puts white text on the main colour (buttons) and uses the accent for links and marks on a white page, so both
 * are checked against white. A colour that is empty or not a full hex value is not checked. Advice only: staff may save either way.
 */
export function contrastChecks(form: Pick<BrandingForm, "primaryColor" | "accentColor">): ContrastCheck[] {
  const out: ContrastCheck[] = [];
  for (const [label, text] of [["Main colour (white text on it)", form.primaryColor], ["Accent colour (on a white page)", form.accentColor]] as const) {
    const colour = text.trim();
    if (!HEX_COLOUR.test(colour)) continue;
    const ratio = contrastRatio(colour, "#ffffff");
    out.push({ label, colour, ratio, ok: ratio >= MIN_CONTRAST });
  }
  return out;
}

export const ratioText = (ratio: number) => `${(Math.floor(ratio * 10) / 10).toFixed(1)}:1`;

/** The address customers sign in at. Never carries a code or a session. */
export const portalSignInPath = (orgCode: string) => `/portal/${encodeURIComponent(orgCode)}`;

/* ---------- claim codes and identities ---------- */

export const CLAIM_STATUS_LABELS = { active: "Active", redeemed: "Used", expired: "Expired", revoked: "Revoked" } as const;
export const CLAIM_STATUS_TONES: Record<keyof typeof CLAIM_STATUS_LABELS, Tone> = { active: "success", redeemed: "secondary", expired: "outline", revoked: "outline" };

export const CLAIM_REASON_LABELS = { no_phone: "No usable phone number", phone_unreachable: "Phone cannot be reached" } as const;

export const IDENTITY_STATUS_LABELS = { active: "Active", disabled: "Disabled" } as const;
export const IDENTITY_STATUS_TONES: Record<keyof typeof IDENTITY_STATUS_LABELS, Tone> = { active: "success", disabled: "destructive" };

export const LINK_VIA_LABELS = { phone_match: "Phone matched", claim_code: "Claim code" } as const;

/** A claim code shown on a slip is wrapped so it reads in groups; the API already formats it as XXXXX-XXXXX. */
export const claimSlipLines = (input: { code: string; customer: string; orgName: string; signInUrl: string; expiresText: string }) => [
  input.orgName,
  "Customer portal claim code",
  input.customer,
  input.code,
  `Valid until ${input.expiresText}`,
  `Sign in at ${input.signInUrl} and choose "I have a claim code".`,
];

/* ---------- complaints ---------- */

export const COMPLAINT_STATUS_LABELS: Record<ComplaintStatus, string> = { open: "Open", in_progress: "In progress", resolved: "Resolved", closed: "Closed" };
export const COMPLAINT_STATUS_TONES: Record<ComplaintStatus, Tone> = { open: "warning", in_progress: "info", resolved: "success", closed: "secondary" };

/** Mirrors the status machine the API enforces (`COMPLAINT_MOVES`); the procedure decides, this is wayfinding. */
export const COMPLAINT_MOVES: Record<ComplaintStatus, readonly ComplaintStatus[]> = {
  open: ["in_progress", "resolved", "closed"],
  in_progress: ["open", "resolved", "closed"],
  resolved: ["open", "in_progress", "closed"],
  closed: [],
};

export const complaintStatusOf = (value: string | undefined): ComplaintStatus | undefined => COMPLAINT_STATUSES.find((s) => s === value);

export const OVERDUE_LABELS = { unassigned: "Not taken up in time", unresolved: "Not resolved in time" } as const;
export type OverdueReason = keyof typeof OVERDUE_LABELS;

/** What a move to this status asks the member for. Resolving tells the customer what was done, so it needs words. */
export function complaintMoveRules(to: ComplaintStatus): { needsText: boolean; customerSeesText: boolean; verb: string } {
  switch (to) {
    case "in_progress":
      return { needsText: false, customerSeesText: true, verb: "Mark in progress" };
    case "resolved":
      return { needsText: true, customerSeesText: true, verb: "Resolve" };
    case "closed":
      return { needsText: false, customerSeesText: true, verb: "Close" };
    case "open":
      return { needsText: false, customerSeesText: true, verb: "Reopen" };
  }
}

export const COMPLAINT_EVENT_LABELS: Record<string, string> = {
  created: "Customer sent the complaint",
  note: "Note",
  response: "Reply to the customer",
  status: "Status changed",
  assigned: "Assigned",
  linked: "Linked to a case",
};

/** Complaint age: "5 hours" under two days, otherwise days. */
export function hoursText(hours: number): string {
  if (hours < 1) return "under an hour";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} days`;
}

/* ---------- complaint categories (the portal.complaints setting) ---------- */

export interface CategoryRow {
  key: string;
  label: string;
}

const CATEGORY_KEY = /^[a-z][a-z0-9_]*$/;

/** A label with no usable key becomes one: lower case, words joined by underscores. */
export function keyFromLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "c_$1")
    .slice(0, 40);
}

export function categoriesToForm(value: unknown): CategoryRow[] {
  const list = typeof value === "object" && value !== null && Array.isArray((value as { categories?: unknown }).categories) ? (value as { categories: unknown[] }).categories : [];
  return list.flatMap((c) => (typeof c === "object" && c !== null ? [{ key: String((c as { key?: unknown }).key ?? ""), label: String((c as { label?: unknown }).label ?? "") }] : []));
}

export type CategoriesResult = { ok: true; value: CategoryRow[] } | { ok: false; problems: string[] };

/** The categories to store: 1 to 30, each with a label and a unique key. A new row may leave the key empty. */
export function categoriesFromForm(rows: readonly CategoryRow[]): CategoriesResult {
  const problems: string[] = [];
  const seen = new Set<string>();
  const value = rows.map((r, i) => {
    const label = r.label.trim();
    const key = r.key.trim() || keyFromLabel(label);
    if (!label) problems.push(`Category ${i + 1}: give it a name`);
    else if (label.length > 80) problems.push(`Category ${i + 1}: the name is at most 80 characters`);
    if (!CATEGORY_KEY.test(key) || key.length > 40) problems.push(`Category ${i + 1}: the key is lower-case letters, digits and underscores, starting with a letter`);
    else if (seen.has(key)) problems.push(`Category ${i + 1}: the key "${key}" is used twice`);
    seen.add(key);
    return { key, label };
  });
  if (value.length === 0) problems.push("Keep at least one category");
  if (value.length > 30) problems.push("At most 30 categories");
  return problems.length ? { ok: false, problems } : { ok: true, value };
}

/* ---------- reading disagreements (M-03, M-11) ---------- */

export const DISAGREEMENT_STATE_LABELS = { open: "Open", confirmed_staff: "Reader's reading kept", accepted_customer: "Customer's reading accepted" } as const;
export const DISAGREEMENT_STATE_TONES: Record<keyof typeof DISAGREEMENT_STATE_LABELS, Tone> = { open: "warning", confirmed_staff: "secondary", accepted_customer: "success" };
export type DisagreementState = keyof typeof DISAGREEMENT_STATE_LABELS;

export const DISAGREEMENT_REASON_LABELS: Record<string, string> = {
  lower: "Customer's reading is lower",
  excess: "Customer's reading is higher than the days explain",
  customer_dispute: "Customer disputes the bill's reading",
};
export const DISAGREEMENT_ORIGIN_LABELS: Record<string, string> = { detected: "Self-reading", bill_dispute: "Bill dispute" };
export const PRIORITY_LABELS = { high: "High", normal: "Normal" } as const;
export const PRIORITY_TONES: Record<keyof typeof PRIORITY_LABELS, Tone> = { high: "destructive", normal: "secondary" };

export const STEP_LABELS: Record<string, string> = {
  reread_requested: "Re-read asked for",
  confirmed_staff: "Reader's reading kept",
  accepted_customer: "Customer's reading accepted",
};

export const PLAUSIBILITY_LABELS = { ok: "Plausible use", high: "Higher than usual", below_baseline: "Below the last reading", unknown: "Cannot judge (no history)" } as const;
export const PLAUSIBILITY_TONES: Record<keyof typeof PLAUSIBILITY_LABELS, Tone> = { ok: "success", high: "warning", below_baseline: "destructive", unknown: "secondary" };

export const COMPARISON_REASON_LABELS: Record<string, string> = {
  within_tolerance: "The readings are within tolerance",
  plausible_usage: "The difference is what the days between them explain",
  no_history: "Not enough history to judge; compared by time alone",
  lower: "The later reading is lower than the earlier one",
  excess: "The gap is more than the meter would plausibly have run",
};

const AGE_BUCKETS = { all: "", fresh: "0-2 days", week: "3-7 days", old: "Over 7 days" } as const;
export type AgeFilter = keyof typeof AGE_BUCKETS;
export const AGE_FILTER_OPTIONS = [
  { value: "fresh", label: "Up to 2 days" },
  { value: "week", label: "3 to 7 days" },
  { value: "old", label: "Over 7 days" },
] as const;
export const ageFilterOf = (v: string | undefined): AgeFilter | undefined => (v === "fresh" || v === "week" || v === "old" ? v : undefined);

export function inAgeFilter(ageDays: number, filter: AgeFilter | undefined): boolean {
  if (!filter) return true;
  if (filter === "fresh") return ageDays <= 2;
  if (filter === "week") return ageDays >= 3 && ageDays <= 7;
  return ageDays > 7;
}

/** "-12.0 days"-style text for the days from the reader's reading to the customer's. */
export function elapsedText(days: number): string {
  const n = Math.abs(days);
  const text = n < 1 ? `${Math.round(n * 24)} hours` : `${(Math.round(n * 10) / 10).toString()} days`;
  if (Math.abs(days) < 1 / 24) return "at about the same time";
  return days >= 0 ? `${text} after the reader` : `${text} before the reader`;
}

/** The sentence under "accept the customer's reading", which differs when the period was billed. */
export function acceptConsequence(billed: boolean, invoiceNumber: string | null): string {
  return billed
    ? `The period is already billed${invoiceNumber ? ` (invoice ${invoiceNumber})` : ""}. Accepting replaces the reader's reading with the customer's and raises a billing correction. The correction is not posted for you: post it from the account's page (Billing corrections), where the grace window and approval rules apply.`
    : "The period is not billed yet. Accepting replaces the reader's reading with the customer's, and the next bill uses it. Nothing is changed in the ledger.";
}

/* ---------- the walking order of a route ---------- */

/** The list with the item at `from` moved to `to` (both zero-based, clamped). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return [...list];
  const target = Math.max(0, Math.min(list.length - 1, to));
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item as T);
  return next;
}

/** A typed position (1-based) for the item at `index`: the new list, or null when the text is not a position on this list. */
export function moveToPosition<T>(list: readonly T[], index: number, text: string): T[] | null {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n < 1 || n > list.length) return null;
  return moveItem(list, index, n - 1);
}

export interface SequencedPoint {
  id: string;
  routeSequence: number | null;
}

/**
 * The points in walking order: sequenced ones by their number, then the unsequenced in the order given (the list's order is
 * creation order, so it is stable). A tie keeps the given order.
 */
export function walkingOrder<T extends SequencedPoint>(points: readonly T[]): T[] {
  return points
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const sa = a.p.routeSequence;
      const sb = b.p.routeSequence;
      if (sa !== null && sb !== null) return sa - sb || a.i - b.i;
      if (sa !== null) return -1;
      if (sb !== null) return 1;
      return a.i - b.i;
    })
    .map((x) => x.p);
}

export const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
