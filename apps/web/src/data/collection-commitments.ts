import { notFound } from "next/navigation";
import { connection } from "next/server";
import { accountLabels } from "./account-labels";
import { orNull } from "./accounts";
import { collectionsFrame, isUuid, requireCollections } from "./collection-tasks";
import { listPeople } from "./people";
import { getApi } from "./session";
import { commitmentStatusOf } from "@/lib/collection-tasks-view";

/** Commitments, newest first, filtered by status and whether they are in good standing (D-02). */
export async function listCommitments(params: { status?: string | undefined; standing?: string | undefined }) {
  await connection();
  const session = await requireCollections();
  const { api } = await getApi();
  const status = commitmentStatusOf(params.status);
  const inGoodStanding = params.standing === "good" ? true : params.standing === "not_good" ? false : undefined;
  const [commitments, kinds] = await Promise.all([
    api.collections.commitments.list({ limit: 200, offset: 0, ...(status ? { status } : {}), ...(inGoodStanding !== undefined ? { inGoodStanding } : {}) }),
    api.collections.commitments.kinds(),
  ]);
  const labels = await accountLabels(commitments.map((c) => c.accountId));
  return { commitments, labels, kinds, truncated: commitments.length === 200, ...collectionsFrame(session) };
}

/** One commitment with its schedule, what is covered and its state history. */
export async function getCommitmentPage(id: string) {
  await connection();
  const session = await requireCollections();
  if (!isUuid(id)) notFound();
  const { api } = await getApi();
  const commitment = await orNull(api.collections.commitments.get({ id }));
  if (!commitment) notFound();
  const [labels, people] = await Promise.all([accountLabels([commitment.accountId]), listPeople()]);
  return { commitment, accountLabel: labels.get(commitment.accountId) ?? null, people, ...collectionsFrame(session) };
}
export type CommitmentPage = Awaited<ReturnType<typeof getCommitmentPage>>;
