import type { Transaction } from "@flowless/db";
import type { ExclusionReason } from "@flowless/shared-types";
import { loadEntitlements } from "../../kernel/entitlement-store";
import { accountsWithOpenDisagreement } from "../metering";
import { pendingClaimsByAccount } from "../payments";
import { mapInChunks } from "./common";
import { goodStandingByAccount } from "./commitments";
import { openDisputeAccounts } from "./ports";

/*
 * Why an account is kept off a disconnection list (D-02). Every source is a published read of its own
 * module and is asked only while that module is licensed for the organization (NF-31), so an unlicensed
 * module changes nothing. An account may have several reasons; all are returned so staff see why.
 *  - commitment_in_good_standing: Collections' own commitments (schedule met, computed today).
 *  - open_dispute: the Disputes port (D-04, N6 registers it; empty until then).
 *  - open_reading_disagreement: Metering's open reading disagreement (M-11).
 *  - pending_payment_claim: Payments' open claim by transaction code (P-10).
 * The portal's open complaint link is not a reason on its own (owner's brief); a dispute that carries a
 * complaint is covered by the dispute.
 */

export interface Exclusion {
  reason: ExclusionReason;
  /** A short description for staff and the opaque reference to open. */
  detail: string;
  ref: string | null;
}

export async function exclusionsFor(tx: Transaction, accountIds: readonly string[], today: string): Promise<Map<string, Exclusion[]>> {
  const out = new Map<string, Exclusion[]>();
  if (accountIds.length === 0) return out;
  const add = (accountId: string, exclusion: Exclusion) => out.set(accountId, [...(out.get(accountId) ?? []), exclusion]);
  const licensed = await loadEntitlements(tx);

  for (const [accountId, c] of await mapInChunks(accountIds, (c) => goodStandingByAccount(tx, c, today))) {
    add(accountId, { reason: "commitment_in_good_standing", detail: c.nextDue ? `Commitment in good standing; next installment ${c.nextDue.dueOn}` : "Commitment in good standing", ref: c.commitmentId });
  }
  const disputes = await openDisputeAccounts.resolve(tx);
  if (disputes) {
    for (const [accountId, list] of await mapInChunks(accountIds, (c) => disputes(tx, c))) for (const d of list) add(accountId, { reason: "open_dispute", detail: `Open dispute ${d.reference}`, ref: d.disputeId });
  }
  if (licensed.includes("metering")) {
    for (const [accountId, list] of await mapInChunks(accountIds, (c) => accountsWithOpenDisagreement(tx, c))) for (const d of list) add(accountId, { reason: "open_reading_disagreement", detail: `Open reading disagreement ${d.reference}`, ref: d.disagreementId });
  }
  if (licensed.includes("payments")) {
    for (const [accountId, list] of await mapInChunks(accountIds, (c) => pendingClaimsByAccount(tx, c))) for (const c of list) add(accountId, { reason: "pending_payment_claim", detail: `Customer says they paid (code ${c.transactionCode})`, ref: c.claimId });
  }
  return out;
}
