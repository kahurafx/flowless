import { PAYMENT_STATES } from "@flowless/shared-types";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { orNull } from "./accounts";
import { listPeople, nameOf } from "./people";
import { getApi, requireModule } from "./session";
import { channelOf, stateOf } from "@/lib/payments-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Payments licensed and `payments:read`; acting needs `payments:allocate`, `:reverse`, `:receipt` or `:configure`, which the buttons check and the procedures enforce. */
export const requirePayments = () => requireModule("payments", "payments:read");

const holds = (session: Awaited<ReturnType<typeof requirePayments>>, p: string) => session.access.permissions.some((x) => x === p);

function frame(session: Awaited<ReturnType<typeof requirePayments>>) {
  return {
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
    currency: session.organization.settings.currency,
    can: {
      allocate: holds(session, "payments:allocate"),
      reverse: holds(session, "payments:reverse"),
      receipt: holds(session, "payments:receipt"),
    },
  };
}

/** The queue: every payment in every state, with counts per state (P-05). `cursor` pages. */
export async function listPaymentQueue(params: { state?: string | undefined; channel?: string | undefined; q?: string | undefined; from?: string | undefined; to?: string | undefined; cursor?: string | undefined }) {
  await connection();
  const session = await requirePayments();
  const { api } = await getApi();
  const state = stateOf(params.state);
  const channel = channelOf(params.channel);
  const day = (text: string | undefined, end: boolean) => (text && /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T${end ? "23:59:59" : "00:00:00"}Z`) : undefined);
  const [page, counts] = await Promise.all([
    api.payments.queue({
      limit: 50,
      ...(state ? { states: [state] } : {}),
      ...(channel ? { channels: [channel] } : {}),
      ...(params.q ? { search: params.q } : {}),
      ...(day(params.from, false) ? { from: day(params.from, false)! } : {}),
      ...(day(params.to, true) ? { to: day(params.to, true)! } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
    }),
    api.payments.counts(),
  ]);
  return { page, counts, ...frame(session) };
}
export type PaymentQueuePage = Awaited<ReturnType<typeof listPaymentQueue>>;

/** One payment with its transition history, raw payload, receipt, staff-only candidates and who did what. */
export async function getPaymentPage(id: string) {
  await connection();
  const session = await requirePayments();
  if (!UUID.test(id)) notFound();
  const { api } = await getApi();
  const detail = await orNull(api.payments.get({ paymentEventId: id }));
  if (!detail) notFound();
  const people = await listPeople();
  const original = detail.payment.duplicateOfEventId;
  return {
    ...detail,
    actors: Object.fromEntries(detail.history.filter((h) => h.actorUserId).map((h) => [h.id, nameOf(people, h.actorUserId) ?? ""])),
    original,
    ...frame(session),
  };
}
export type PaymentPage = Awaited<ReturnType<typeof getPaymentPage>>;

/** Suspense (P-06): unmatched payments oldest first, with age and owner. */
export async function getSuspense() {
  await connection();
  const session = await requirePayments();
  const { api } = await getApi();
  const [items, people] = await Promise.all([api.payments.suspense.list({ limit: 100 }), listPeople()]);
  return { items, owners: Object.fromEntries(items.flatMap((i) => (i.ownerUserId ? [[i.id, nameOf(people, i.ownerUserId) ?? ""]] : []))), ...frame(session) };
}
export type SuspensePage = Awaited<ReturnType<typeof getSuspense>>;

/** Manual receipts (P-09): the recent cash, cheque and bulk payments and whether the member may record one. */
export async function getManualReceipts() {
  await connection();
  const session = await requirePayments();
  const { api } = await getApi();
  const page = await api.payments.queue({ limit: 30, channels: ["cash", "cheque", "bulk"] });
  const approvals = holds(session, "payments:receipt") ? await Promise.all([api.approvals.list({ view: "open" }), api.approvals.list({ view: "closed" })]).then((l) => l.flat()) : [];
  return {
    page,
    pendingApprovals: approvals.filter((a) => a.kind === "payments.manual_receipt" && a.status === "pending").length,
    ...frame(session),
  };
}

export async function listPaymentClaims(status: string | undefined) {
  await connection();
  const session = await requirePayments();
  const { api } = await getApi();
  const s = status === "resolved" || status === "all" ? status : "open";
  const [claims, people] = await Promise.all([api.payments.claims.list({ status: s, limit: 100 }), listPeople()]);
  return { claims, status: s, claimants: Object.fromEntries(claims.flatMap((c) => (c.claimedByUserId ? [[c.id, nameOf(people, c.claimedByUserId) ?? ""]] : []))), ...frame(session) };
}

/** Statement import (P-01): batches, and the configured column mapping as a hint for the upload. */
export async function listStatementBatches() {
  await connection();
  const session = await requireModule("payments", "payments:read");
  const { api } = await getApi();
  const [batches, settings] = await Promise.all([api.payments.statements.list(), holds(session, "settings:manage") ? api.config.list() : Promise.resolve(null)]);
  const format = settings?.find((s) => s.key === "payments.statement_format")?.value ?? null;
  return { batches, format: format as { delimiter?: string; hasHeader?: boolean; dateFormat?: string; columns?: Record<string, string | number | undefined> } | null, formatKnown: settings !== null, ...frame(session) };
}

export async function getStatementBatch(batchId: string) {
  await connection();
  const session = await requirePayments();
  if (!UUID.test(batchId)) notFound();
  const { api } = await getApi();
  const detail = await orNull(api.payments.statements.get({ batchId }));
  if (!detail) notFound();
  const preview = detail.summary.committedAt ? null : await api.payments.statements.preview({ batchId });
  return { detail, preview, ...frame(session) };
}
export type StatementBatchPage = Awaited<ReturnType<typeof getStatementBatch>>;

/** Reconciliation (P-08): the daily summary and the newest runs. Needs full scope; a limited member is refused by the API. */
export async function getReconciliation() {
  await connection();
  const session = await requirePayments();
  const { api } = await getApi();
  const [summary, runs] = await Promise.all([api.payments.reconciliation.summary({}), api.payments.reconciliation.runs({ limit: 30 })]);
  return { summary, runs, ...frame(session) };
}

export async function getReconciliationRun(runId: string, problemsOnly: boolean) {
  await connection();
  const session = await requirePayments();
  if (!UUID.test(runId)) notFound();
  const { api } = await getApi();
  const detail = await orNull(api.payments.reconciliation.get({ runId, problemsOnly }));
  if (!detail) notFound();
  const people = await listPeople();
  return { ...detail, owners: Object.fromEntries(detail.items.flatMap((i) => (i.exception?.ownerUserId ? [[i.id, nameOf(people, i.exception.ownerUserId) ?? ""]] : []))), problemsOnly, ...frame(session) };
}
export type ReconciliationRunPage = Awaited<ReturnType<typeof getReconciliationRun>>;

/** Provider credentials (P-11): masks only, never the values. `payments:configure`. */
export async function getProviderCredentials() {
  await connection();
  const session = await requireModule("payments", "payments:configure");
  const { api } = await getApi();
  const [list, people] = await Promise.all([api.payments.credentials.list(), listPeople()]);
  return {
    providers: list.map((c) => ({ ...c, updatedBy: nameOf(people, c.updatedByUserId) })),
    locale: session.organization.settings.locale,
    timeZone: session.organization.settings.timeZone,
  };
}

export const PAYMENT_STATE_LIST = PAYMENT_STATES;
