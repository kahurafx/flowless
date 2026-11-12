import type { Transaction } from "@flowless/db";
import { definePort } from "../../kernel/port-registry";

/** An open dispute on an account (D-04, Phase 10 N6 fills this). */
export interface OpenDispute {
  disputeId: string;
  reference: string;
}

/**
 * Which of these accounts have a dispute still open. The Disputes step registers the handler from its
 * `registerKernel` (with `requires` naming its licences); until then the port is empty and no account is
 * excluded for a dispute. Collections never reads a dispute table.
 */
export type OpenDisputeAccounts = (tx: Transaction, accountIds: readonly string[]) => Promise<Map<string, OpenDispute[]>>;

export const openDisputeAccounts = definePort<OpenDisputeAccounts>();
export const registerOpenDisputeAccounts = openDisputeAccounts.register;
