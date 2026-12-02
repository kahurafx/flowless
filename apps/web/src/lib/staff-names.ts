import type { ModuleKey, Permission } from "@flowless/shared-types";

/*
 * Exceptions and messages about a staff member or a setting carry ids and keys (K-07, N-07,
 * X-02). These turn them into words, using only what the viewer was already given, and link
 * only to pages the viewer may open.
 */

export interface SubjectViewer {
  permissions: readonly Permission[];
  entitlements: readonly ModuleKey[];
  /** The members the viewer could read, by user id. */
  names: ReadonlyMap<string, string>;
  /** Accounts the viewer could read, by account id: many exceptions name the account by id, not number. */
  accounts?: ReadonlyMap<string, { number: string; customerName: string }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The account ids among exception subjects, so a caller can look their numbers up. */
export const accountIdsOf = (subjects: readonly { kind: string; ref: string }[]): string[] => [
  ...new Set(subjects.filter((s) => s.kind === "account" && UUID.test(s.ref)).map((s) => s.ref)),
];

export interface SubjectView {
  /** What to show instead of the reference. */
  label: string;
  /** The reference is a code (account number, id), shown as one. */
  code: boolean;
  link: { href: string; label: string } | null;
}

const memberHref = (userId: string) => `/settings/team?member=${encodeURIComponent(userId)}`;

/** Settings exceptions are raised about, with the page that edits each. */
const SETTINGS: Record<string, { label: string; href: string; module: ModuleKey }> = {
  "work-orders.notifications": { label: "Job assignment notices setting", href: "/settings/work-orders", module: "work-orders" },
};

export function subjectView(subject: { kind: string; ref: string }, viewer: SubjectViewer): SubjectView {
  if (subject.kind === "member") {
    const name = viewer.names.get(subject.ref);
    return {
      label: name ?? "Former member",
      code: false,
      link: name && viewer.permissions.includes("access:manage") ? { href: memberHref(subject.ref), label: "Open team member" } : null,
    };
  }
  if (subject.kind === "setting") {
    const known = SETTINGS[subject.ref];
    if (!known) return { label: subject.ref, code: true, link: null };
    const may = viewer.permissions.includes("settings:manage") && viewer.entitlements.includes(known.module);
    return { label: known.label, code: false, link: may ? { href: known.href, label: "Open setting" } : null };
  }
  if (subject.kind === "account" && UUID.test(subject.ref)) {
    const account = viewer.accounts?.get(subject.ref);
    if (!account) return { label: "An account you cannot open", code: false, link: null };
    return {
      label: `${account.number} · ${account.customerName}`,
      code: false,
      link: { href: `/accounts/${encodeURIComponent(account.number)}`, label: "Open account" },
    };
  }
  return { label: subject.ref, code: true, link: null };
}

/**
 * Who a message went to. A staff message (it names a member) never carries the number, so the
 * member's name stands in; one the viewer cannot name is still said to be staff.
 */
export function recipientView(
  message: { recipient: string; recipientUserId: string | null },
  viewer: Pick<SubjectViewer, "permissions" | "names">,
): { text: string; staff: boolean; href: string | null } {
  if (!message.recipientUserId) return { text: message.recipient, staff: false, href: null };
  const name = viewer.names.get(message.recipientUserId);
  return {
    text: name ? `${name} (staff)` : "A staff member",
    staff: true,
    href: name && viewer.permissions.includes("access:manage") ? memberHref(message.recipientUserId) : null,
  };
}
