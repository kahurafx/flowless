import { todayIn } from "@flowless/shared-types";
import { connection } from "next/server";
import { collectionsFrame, requireCollections } from "./collection-tasks";
import { listPeople } from "./people";
import { getApi } from "./session";
import { isRecommendation, periodOf, reasonOf, statusOf } from "@/lib/final-bill-review-view";

type Api = Awaited<ReturnType<typeof getApi>>["api"];
export type ReviewRow = Awaited<ReturnType<Api["collections"]["finalBillReview"]["list"]>>["rows"][number];

/**
 * The month-open review of disconnections and pending final bills (B-12). Needs Collections licensed and
 * `collections:read` (else not found) and `billing:read` (the screen shows Billing's facts; without it the page says
 * so instead of failing). Acting (`billing:run`) is checked by the buttons and by Billing's procedures.
 */
export async function getFinalBillReview(params: { period?: string | undefined; status?: string | undefined; reason?: string | undefined; recommendation?: string | undefined; cursor?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const frame = collectionsFrame(session);
  const can = { ...frame.can, read: session.access.permissions.includes("billing:read"), run: session.access.permissions.includes("billing:run") };
  const today = todayIn(frame.timeZone);
  const period = periodOf(params.period, today);
  const status = statusOf(params.status);
  const reason = reasonOf(params.reason);
  const recommendation = isRecommendation(params.recommendation) ? params.recommendation : undefined;
  const base = { ...frame, can, period, status: status ?? null, reason: reason ?? null, recommendation: recommendation ?? null, today };
  if (!can.read) return { ...base, forbidden: true as const, rows: [] as ReviewRow[], nextCursor: null, checked: { metering: false, inventory: false, workOrders: false }, people: [] };
  const { api } = await getApi();
  const [result, people] = await Promise.all([
    api.collections.finalBillReview.list({ period, limit: 50, ...(status ? { status } : {}), ...(reason ? { reason } : {}), ...(params.cursor ? { cursor: params.cursor } : {}) }),
    listPeople(),
  ]);
  // The recommendation is worked out per row, so it filters the page after it is read (a page can be short).
  const rows = recommendation ? result.rows.filter((r) => r.recommendation === recommendation) : result.rows;
  return { ...base, forbidden: false as const, rows, nextCursor: result.nextCursor, checked: result.checked, people };
}
export type FinalBillReviewData = Awaited<ReturnType<typeof getFinalBillReview>>;
