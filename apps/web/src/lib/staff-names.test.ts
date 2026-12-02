import { describe, expect, it } from "vitest";
import { accountIdsOf, recipientView, subjectView, type SubjectViewer } from "./staff-names";

const ID = "0199a000-0000-7000-8000-000000000001";
const viewer = (over: Partial<SubjectViewer> = {}): SubjectViewer => ({
  permissions: ["access:manage", "settings:manage"],
  entitlements: ["work-orders"],
  names: new Map([[ID, "Juma Otieno"]]),
  ...over,
});

describe("exception subjects about staff and settings (K-07, X-02)", () => {
  it("names a member and links to them only for someone who manages access", () => {
    expect(subjectView({ kind: "member", ref: ID }, viewer())).toEqual({ label: "Juma Otieno", code: false, link: { href: `/settings/team?member=${ID}`, label: "Open team member" } });
    expect(subjectView({ kind: "member", ref: ID }, viewer({ permissions: ["exceptions:read"] })).link).toBeNull();
  });

  it("never shows a raw id for a member who is gone", () => {
    expect(subjectView({ kind: "member", ref: ID }, viewer({ names: new Map() }))).toEqual({ label: "Former member", code: false, link: null });
  });

  it("names the assignment notices setting and links where it may be edited", () => {
    const subject = { kind: "setting", ref: "work-orders.notifications" };
    expect(subjectView(subject, viewer())).toMatchObject({ label: "Job assignment notices setting", link: { href: "/settings/work-orders" } });
    expect(subjectView(subject, viewer({ permissions: [] })).link).toBeNull();
    expect(subjectView(subject, viewer({ entitlements: ["gis"] })).link).toBeNull();
  });

  it("falls back to the key for a setting it does not know, and leaves other subjects alone", () => {
    expect(subjectView({ kind: "setting", ref: "billing.policy" }, viewer())).toEqual({ label: "billing.policy", code: true, link: null });
    expect(subjectView({ kind: "account", ref: "1008-4" }, viewer())).toEqual({ label: "1008-4", code: true, link: null });
  });
});

describe("exception subjects that are accounts", () => {
  const ACCOUNT = "0199a000-0000-7000-8000-0000000000aa";
  const accounts = new Map([[ACCOUNT, { number: "1008-4", customerName: "Wanjiru Kamau" }]]);

  it("shows number and customer for an account id, linking to the account", () => {
    expect(subjectView({ kind: "account", ref: ACCOUNT }, viewer({ accounts }))).toEqual({
      label: "1008-4 · Wanjiru Kamau",
      code: false,
      link: { href: "/accounts/1008-4", label: "Open account" },
    });
  });

  it("never shows an account id the viewer cannot resolve", () => {
    const view = subjectView({ kind: "account", ref: ACCOUNT }, viewer());
    expect(view.label).not.toContain(ACCOUNT);
    expect(view.link).toBeNull();
  });

  it("lists only the account ids to look up", () => {
    expect(accountIdsOf([{ kind: "account", ref: ACCOUNT }, { kind: "account", ref: ACCOUNT }, { kind: "account", ref: "1008-4" }, { kind: "member", ref: ID }])).toEqual([ACCOUNT]);
  });
});

describe("who a message went to (N-07)", () => {
  it("keeps a customer's recipient as it is", () => {
    expect(recipientView({ recipient: "254700000001", recipientUserId: null }, viewer())).toEqual({ text: "254700000001", staff: false, href: null });
  });

  it("names the staff member, linking only for someone who manages access", () => {
    const message = { recipient: "staff member", recipientUserId: ID };
    expect(recipientView(message, viewer())).toEqual({ text: "Juma Otieno (staff)", staff: true, href: `/settings/team?member=${ID}` });
    expect(recipientView(message, viewer({ permissions: [] })).href).toBeNull();
    expect(recipientView(message, viewer({ names: new Map() }))).toEqual({ text: "A staff member", staff: true, href: null });
  });
});
