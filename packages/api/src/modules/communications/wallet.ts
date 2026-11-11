import { memberPermission, type Transaction } from "@flowless/db";
import { message, walletLedger } from "@flowless/db/schema/communications";
import { effectivePermissions } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { systemEnv, type ActionEnv, type UserActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { openDedupeKeys, raiseException, resolveByDedupeKey } from "../../kernel/exception-store";
import { defineJob } from "../../kernel/jobs";
import { notify } from "../../kernel/notification-store";
import { isUniqueViolation } from "../../kernel/pg-errors";
import { activeProvider } from "./credentials";
import { adapterFor, getHttp } from "./providers";
import { walletSetting } from "./settings";

/*
 * The SMS wallet (N-05, N-06). Top-ups, adjustments and charges are rows of the append-only
 * `wallet_ledger`; the balance is the sum of a currency's rows, computed when asked. A top-up is
 * idempotent by its reference (a repeat returns the first entry, another amount under the same
 * reference is CONFLICT). The low-balance alert fires once per crossing: while the balance is
 * under the threshold one exception stays open, and its id is part of the notification key; it is
 * resolved when the balance is back at or over the threshold, so the next fall alerts again.
 * Reconciliation compares what the ledger charged with what the provider reported (the cost on
 * each message, and the provider's own balance where its adapter can be asked) and keeps one open
 * `WALLET_VARIANCE` exception per currency while they differ.
 */

export const LOW_BALANCE_PREFIX = "communications.low_balance:";
export const lowBalanceKey = (currency: string) => `${LOW_BALANCE_PREFIX}${currency}`;
export const varianceKey = (currency: string) => `communications.wallet_variance:${currency}`;

export const topUpInput = z.object({
  amount: z.bigint().min(1n).max(10n ** 12n),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** The payment reference (M-Pesa code, bank slip). Entering the same reference again changes nothing. */
  reference: z.string().trim().min(1).max(100),
  note: z.string().trim().max(500).default(""),
});

export async function balanceIn(tx: Transaction, currency: string): Promise<bigint> {
  const [row] = await tx.select({ balance: sql<string>`coalesce(sum(${walletLedger.amount}), 0)::text` }).from(walletLedger).where(eq(walletLedger.currency, currency));
  return BigInt(row?.balance ?? "0");
}

export const ledgerInput = z.object({ currency: z.string().regex(/^[A-Z]{3}$/).optional(), limit: z.number().int().min(1).max(200).default(50) });

export async function listLedger(tx: Transaction, input: z.infer<typeof ledgerInput>) {
  return tx
    .select()
    .from(walletLedger)
    .where(input.currency ? eq(walletLedger.currency, input.currency) : undefined)
    .orderBy(desc(walletLedger.createdAt), desc(walletLedger.id))
    .limit(input.limit);
}

/** N-05: adds money to the wallet. Idempotent by reference. */
export async function topUp(env: UserActionEnv, input: z.infer<typeof topUpInput>): Promise<{ id: string; balance: bigint; replayed: boolean }> {
  const { tx, organizationId } = env;
  const [existing] = await tx.select().from(walletLedger).where(and(eq(walletLedger.kind, "top_up"), eq(walletLedger.reference, input.reference)));
  if (existing) {
    if (existing.amount !== input.amount || existing.currency !== input.currency) {
      throw new TRPCError({ code: "CONFLICT", message: `Reference ${input.reference} was already used for a different top-up` });
    }
    return { id: existing.id, balance: await balanceIn(tx, input.currency), replayed: true };
  }
  let row;
  try {
    [row] = await tx
      .transaction((sp) =>
        sp.insert(walletLedger).values({ organizationId, kind: "top_up", amount: input.amount, currency: input.currency, reference: input.reference, note: input.note, actorUserId: env.actor.userId }).returning({ id: walletLedger.id }),
      );
  } catch (error) {
    if (isUniqueViolation(error)) throw new TRPCError({ code: "CONFLICT", message: `Reference ${input.reference} was just used; try again` });
    throw error;
  }
  await env.audit({ action: "communications.wallet_top_up", subjectType: "wallet", subjectId: row!.id, after: { amount: input.amount.toString(), currency: input.currency, reference: input.reference } });
  await checkLowBalance(tx, organizationId);
  return { id: row!.id, balance: await balanceIn(tx, input.currency), replayed: false };
}

/** Users holding `communications:configure`: role defaults from the roster function plus explicit grants. */
export async function configurers(tx: Transaction): Promise<string[]> {
  const members = await tx.execute<{ user_id: string; role: string }>(sql`select user_id, role from kernel.organization_member_roles()`);
  const grants = await tx.select({ userId: memberPermission.userId, permission: memberPermission.permission }).from(memberPermission);
  return members
    .filter((m) => effectivePermissions(m.role, grants.filter((g) => g.userId === m.user_id).map((g) => g.permission)).has("communications:configure"))
    .map((m) => m.user_id);
}

/**
 * Alerts when the balance of the threshold's currency is under the threshold, once per crossing,
 * and clears the alert when it is back over. Call after anything that moves the balance.
 */
export async function checkLowBalance(tx: Transaction, organizationId: string): Promise<"alerted" | "open" | "clear" | "off"> {
  const { lowBalanceThreshold, currency } = (await readSetting(tx, walletSetting)).value;
  if (lowBalanceThreshold <= 0) return "off";
  const key = lowBalanceKey(currency);
  const balance = await balanceIn(tx, currency);
  const open = (await openDedupeKeys(tx, key)).has(key);
  if (balance >= BigInt(lowBalanceThreshold)) {
    if (open) await resolveByDedupeKey(tx, key, "The SMS wallet is back over its threshold");
    return "clear";
  }
  if (open) return "open";
  const { id } = await raiseException(tx, organizationId, {
    type: "WALLET_LOW_BALANCE",
    source: "communications",
    title: `The SMS wallet is low (${currency})`,
    detail: `The balance is ${balance} minor units, under the threshold of ${lowBalanceThreshold}. Messages are held when it cannot cover one. Top it up.`,
    subject: { kind: "message", ref: key },
    dedupeKey: key,
  });
  for (const userId of await configurers(tx)) {
    await notify(tx, organizationId, {
      to: { userId },
      topic: "communications.wallet_low",
      title: "The SMS wallet is low",
      body: `The ${currency} balance is under ${lowBalanceThreshold} minor units.`,
      link: "/communications",
      dedupeKey: `${key}:${id}`,
    });
  }
  return "alerted";
}

export interface CurrencyReconciliation {
  currency: string;
  /** Sum of the provider-reported cost on messages that were accepted. */
  providerCost: bigint;
  /** What the ledger charged for them (charges less refunds, as a positive amount). */
  ledgerCharged: bigint;
  variance: bigint;
  /** Messages whose charge is missing or differs from their cost (up to 50). */
  mismatches: { messageId: string; cost: bigint; charged: bigint }[];
  /** The provider's own balance and how it compares to the ledger's, when the adapter can be asked. */
  providerBalance: { amount: bigint; ledgerBalance: bigint; variance: bigint } | null;
  ok: boolean;
}

/** N-05: compares the ledger with what the provider reported, per currency, and keeps the variance exception in step. */
export async function reconcileWallet(env: ActionEnv, now = new Date()): Promise<CurrencyReconciliation[]> {
  const { tx, organizationId } = env;
  const { varianceTolerance } = (await readSetting(tx, walletSetting)).value;
  const costed = await tx
    .select({ id: message.id, cost: message.cost, currency: message.currency })
    .from(message)
    .where(and(inArray(message.status, ["submitted", "delivered", "failed"]), sql`${message.cost} > 0`));
  const charges = await tx
    .select({ messageId: walletLedger.messageId, currency: walletLedger.currency, net: sql<string>`(-sum(${walletLedger.amount}))::text` })
    .from(walletLedger)
    .where(and(inArray(walletLedger.kind, ["charge", "refund"]), sql`${walletLedger.messageId} is not null`))
    .groupBy(walletLedger.messageId, walletLedger.currency);
  const chargedBy = new Map(charges.map((c) => [c.messageId!, BigInt(c.net)]));

  const currencies = new Set<string>([...costed.map((m) => m.currency!), ...charges.map((c) => c.currency)]);
  const provider = await activeProvider(tx, organizationId);
  const adapter = provider ? adapterFor(provider.provider) : undefined;
  const results: CurrencyReconciliation[] = [];
  for (const currency of [...currencies].sort()) {
    const rows = costed.filter((m) => m.currency === currency);
    const providerCost = rows.reduce((s, m) => s + m.cost!, 0n);
    const ledgerCharged = rows.reduce((s, m) => s + (chargedBy.get(m.id) ?? 0n), 0n);
    const mismatches = rows.flatMap((m) => ((chargedBy.get(m.id) ?? 0n) === m.cost! ? [] : [{ messageId: m.id, cost: m.cost!, charged: chargedBy.get(m.id) ?? 0n }])).slice(0, 50);
    let providerBalance: CurrencyReconciliation["providerBalance"] = null;
    if (provider && adapter?.queryBalance) {
      const answer = await adapter.queryBalance(getHttp(), provider.credentials, now);
      if (answer && answer.currency === currency) {
        const ledgerBalance = await balanceIn(tx, currency);
        providerBalance = { amount: answer.amount, ledgerBalance, variance: ledgerBalance - answer.amount };
      }
    }
    const abs = (n: bigint) => (n < 0n ? -n : n);
    const tolerance = BigInt(varianceTolerance);
    const variance = ledgerCharged - providerCost;
    const ok = abs(variance) <= tolerance && mismatches.length === 0 && (!providerBalance || abs(providerBalance.variance) <= tolerance);
    results.push({ currency, providerCost, ledgerCharged, variance, mismatches, providerBalance, ok });
    const key = varianceKey(currency);
    if (ok) {
      await resolveByDedupeKey(tx, key, "The wallet agrees with the provider");
    } else {
      const parts = [
        `Ledger charged ${ledgerCharged}, the provider reported ${providerCost} (difference ${variance}).`,
        mismatches.length ? `${mismatches.length} message(s) are charged differently from their cost.` : "",
        providerBalance ? `Provider balance ${providerBalance.amount}, ledger balance ${providerBalance.ledgerBalance} (difference ${providerBalance.variance}).` : "",
      ].filter(Boolean);
      await raiseException(tx, organizationId, {
        type: "WALLET_VARIANCE",
        source: "communications",
        title: `The SMS wallet does not agree with the provider (${currency})`,
        detail: parts.join(" "),
        subject: { kind: "message", ref: key },
        dedupeKey: key,
      });
    }
  }
  await env.audit({
    action: "communications.wallet_reconciled",
    subjectType: "wallet",
    subjectId: organizationId,
    after: { currencies: results.map((r) => ({ currency: r.currency, ok: r.ok, variance: r.variance.toString() })) },
  });
  return results;
}

/** The scheduled form of the reconciliation (a job so a failure becomes an exception with an owner). */
export const reconcileWalletJob = defineJob({
  type: "communications.reconcile_wallet",
  module: "communications",
  label: "SMS wallet reconciliation",
  schema: z.object({}),
  async run(ctx) {
    return ctx.withTenant(async (tx) => (await reconcileWallet(systemEnv(tx, ctx.organizationId))).map((r) => ({ currency: r.currency, ok: r.ok, variance: r.variance.toString() })));
  },
});
