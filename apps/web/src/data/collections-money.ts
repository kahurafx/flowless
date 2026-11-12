import { DISPUTE_STATUSES, WRITE_OFF_KINDS, type WriteOffKind } from "@flowless/shared-types";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { listPeople } from "./people";
import { getApi, requireModule } from "./session";
import { disputableDocuments, groupByOf, offsetOf, AGEING_PAGE } from "@/lib/collections-money-view";

/*
 * Data for the Disputes, write-off and penalty waiver, and debtor ageing screens (Phase 10 N8c: D-04, D-05, D-06).
 * Every function needs Collections licensed and `collections:read`; the procedures enforce the rest (K-03 scope on
 * write-offs and ageing, `collections:manage` for changes). Buttons are shown from `can`, which is wayfinding only.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Session = Awaited<ReturnType<typeof requireCollections>>;
export const requireCollections = () => requireModule("collections", "collections:read");

const holds = (s: Session, p: string) => s.access.permissions.some((x) => x === p);

function frame(s: Session) {
  return {
    locale: s.organization.settings.locale,
    timeZone: s.organization.settings.timeZone,
    currency: s.organization.settings.currency,
    can: {
      manage: holds(s, "collections:manage"),
      writeOff: holds(s, "collections:write_off"),
      approve: holds(s, "billing:approve") || holds(s, "collections:approve_rebate"),
      settings: holds(s, "settings:manage"),
      accounts: s.organization.entitlements.includes("accounts") && holds(s, "accounts:read"),
      billing: s.organization.entitlements.includes("billing") && holds(s, "billing:read"),
    },
    modules: {
      portal: s.organization.entitlements.includes("portal") && holds(s, "portal:manage") && s.access.scope.kind === "all",
      metering: s.organization.entitlements.includes("metering") && holds(s, "readings:read"),
      workOrders: s.organization.entitlements.some((m) => m === "work-orders") && holds(s, "work_orders:read"),
      workOrdersLicensed: s.organization.entitlements.some((m) => m === "work-orders"),
    },
  };
}

/* ---------- disputes ---------- */

/** What the member may do on the Collections money screens, for page headers. */
export async function getCollectionsAccess() {
  const session = await requireCollections();
  return frame(session);
}

export async function listDisputes(params: { status?: string | undefined; q?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const status = DISPUTE_STATUSES.find((s) => s === params.status);
  const open = params.status === "live";
  const rows = await api.collections.disputes.list({ limit: 200, ...(status ? { status } : {}), ...(open ? { open: true } : {}) });
  const q = params.q?.trim().toLowerCase();
  const shown = q ? rows.filter((r) => [r.reference, r.accountNumber, r.customerName, r.billNumber].some((v) => v?.toLowerCase().includes(q))) : rows;
  return { rows: shown, people: await listPeople(), ...frame(session) };
}

/** One case: the log, the bill, the rebate's approval with its levels, linked records and the options to link more. */
export async function getDisputePage(id: string) {
  await connection();
  const session = await requireCollections();
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const dispute = await orNull(api.collections.disputes.get({ id }));
  if (!dispute) notFound();
  const f = frame(session);
  // A case that names no bill (a period, or the account) needs one chosen when it is decided.
  const needsBill = dispute.status === "open" && !dispute.billDocumentId && f.can.manage;
  const [people, bill, approval, pending, settings, billOptions] = await Promise.all([
    listPeople(),
    dispute.billDocumentId && f.can.billing ? orNull(api.billing.documents.get({ id: dispute.billDocumentId })) : Promise.resolve(null),
    dispute.approvalId ? orNull(api.approvals.get({ id: dispute.approvalId })) : Promise.resolve(null),
    // The things a case can still be linked to: this account's complaints and open reading disagreements.
    dispute.status === "open" && f.can.manage ? linkOptions(api, f, dispute.accountId) : Promise.resolve({ complaints: [], disagreements: [] }),
    // The caps are in a setting that only settings managers can read; others see a general sentence.
    f.can.settings ? api.config.list() : Promise.resolve(null),
    needsBill && f.can.billing ? api.billing.documents.list({ accountId: dispute.accountId, limit: 60 }) : Promise.resolve([]),
  ]);
  const rebate = (settings?.find((s) => s.key === "collections.disputes")?.value as { rebate?: { maxPercentBp?: number; maxAmount?: string | null } } | undefined)?.rebate;
  const caps = rebate ? { maxPercentBp: rebate.maxPercentBp ?? 10000, maxAmount: rebate.maxAmount ?? null } : null;
  const decideBills = needsBill ? disputableDocuments(billOptions).map((b) => ({ id: b.id, label: `${b.number} · ${b.kind === "debit_note" ? "debit note" : "invoice"}${b.issuedOn ? ` · ${b.issuedOn}` : ""}` })) : null;
  return { dispute, people, bill, approval, linkOptions: pending, caps, decideBills, ...f };
}
export type DisputePage = Awaited<ReturnType<typeof getDisputePage>>;

type Api = Awaited<ReturnType<typeof getApi>>["api"];

async function linkOptions(api: Api, f: ReturnType<typeof frame>, accountId: string) {
  const [complaints, disagreements] = await Promise.all([
    f.modules.portal ? api.portal.complaintDesk.list({ accountId, limit: 50 }).catch(() => []) : Promise.resolve([]),
    f.modules.metering ? api.metering.disagreements.list({ state: "open", limit: 200 }).catch(() => []) : Promise.resolve([]),
  ]);
  return {
    complaints: complaints.filter((c) => c.status !== "closed").map((c) => ({ id: c.id, label: `${c.reference} (${c.status.replace("_", " ")})` })),
    disagreements: disagreements.filter((d) => d.accountId === accountId).map((d) => ({ id: d.id, label: d.reference })),
  };
}

/**
 * The form to open a case. With `account` (a number) it offers that account's invoices and debit notes; the optional
 * `complaint` and `disagreement` ids (from the screens they come from) are carried into the case.
 */
export async function getNewDisputeForm(params: { account?: string | undefined; complaint?: string | undefined; disagreement?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  if (!holds(session, "collections:manage")) notFound();
  const { api } = await getApi();
  const f = frame(session);
  const number = params.account?.trim();
  const account = number ? await orNull(api.accounts.get({ number })) : null;
  const documents =
    account && f.can.billing ? disputableDocuments(await api.billing.documents.list({ accountId: account.id, limit: 60 })) : [];
  const complaintId = params.complaint && UUID.test(params.complaint) ? params.complaint : undefined;
  const disagreementId = params.disagreement && UUID.test(params.disagreement) ? params.disagreement : undefined;
  return {
    searched: Boolean(number),
    account: account ? { id: account.id, number: account.number, customerName: account.customerName } : null,
    documents: documents.map((d) => ({ id: d.id, number: d.number, kind: d.kind, total: d.total, issuedOn: d.issuedOn, periodFrom: d.periodFrom, periodTo: d.periodTo })),
    complaintId,
    disagreementId,
    ...f,
  };
}

/* ---------- write-offs and waivers ---------- */

export async function getWriteOffsPage(params: { account?: string | undefined; kind?: string | undefined; after?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const f = frame(session);
  const kind: WriteOffKind | undefined = WRITE_OFF_KINDS.find((k) => k === params.kind);
  const number = params.account?.trim();
  const account = number && f.can.accounts ? await orNull(api.accounts.get({ number })) : null;
  const offset = offsetOf(params.after);
  const PAGE = 50;
  const [rows, position, reasons, people] = await Promise.all([
    api.collections.writeOffs.list({ limit: PAGE + 1, offset, ...(account ? { accountId: account.id } : {}), ...(kind ? { kind } : {}) }),
    account ? orNull(api.collections.writeOffs.position({ accountId: account.id })) : Promise.resolve(null),
    api.collections.writeOffs.reasons({}),
    listPeople(),
  ]);
  return {
    rows: rows.slice(0, PAGE),
    nextOffset: rows.length > PAGE ? offset + PAGE : null,
    account: account ? { id: account.id, number: account.number, customerName: account.customerName } : null,
    searched: Boolean(number),
    position,
    reasons: reasons.map((r) => ({ code: r.code, label: r.label, kinds: r.kinds, maxAmount: r.maxAmount })),
    people,
    ...f,
  };
}
export type WriteOffsPage = Awaited<ReturnType<typeof getWriteOffsPage>>;

/* ---------- ageing ---------- */

export async function getAgeingPage(params: { groupBy?: string | undefined; asOf?: string | undefined; after?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const groupBy = groupByOf(params.groupBy);
  const asOf = params.asOf && /^\d{4}-\d{2}-\d{2}$/.test(params.asOf) ? params.asOf : undefined;
  const offset = offsetOf(params.after);
  const [report, people] = await Promise.all([api.collections.ageing.report({ groupBy, limit: AGEING_PAGE, offset, ...(asOf ? { asOf } : {}) }), listPeople()]);
  return { report, groupBy, asOf: report.asOf, offset, pageSize: AGEING_PAGE, people, ...frame(session) };
}
export type AgeingPage = Awaited<ReturnType<typeof getAgeingPage>>;
