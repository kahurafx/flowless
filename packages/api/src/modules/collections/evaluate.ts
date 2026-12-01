import type { Transaction } from "@flowless/db";
import { collectionRun, collectionTask } from "@flowless/db/schema/collections";
import { addDays, toDecimalString, type EvaluationTrigger, todayIn } from "@flowless/shared-types";
import { inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { ActionEnv } from "../../kernel/action-env";
import { readSetting } from "../../kernel/config-store";
import { notify } from "../../kernel/notification-store";
import { organizationCurrencyOf } from "../../kernel/report-run";
import { accountContacts, type AccountContact } from "../accounts";
import { overdueArrears } from "../billing";
import { checkCommitments, type CommitmentCheck } from "./commitments";
import { mapInChunks, todayOf } from "./common";
import { evaluateAll, type ArrearsFact, type Stage, type StageHit } from "./rules";
import { includeImportedSetting, rulesSetting } from "./settings";
import { createTask, isOpen, lastClosed, moveTask, type TaskRow } from "./tasks";
import { organizationTimeZone } from "../../kernel/regional";

/*
 * The evaluation run (D-01, D-02): one pass over the organization's arrears.
 *  1. Facts: Billing's `overdueArrears` (one grouped read, paged). Native overdue amounts and dates only, unless the
 *     organization set `collections.includeImportedArrears`; then the imported balance and its date join in.
 *  2. The pure evaluator gives each account the highest stage it has reached.
 *  3. Tasks, idempotently: at most one open task per account and stage (also a database rule). After a task of the
 *     stage was closed by a person, no new one for `repeatAfterDays`; closing because the arrears cleared does not
 *     delay a new episode. Reaching a higher stage supersedes the account's open notice tasks of lower stages; an
 *     account with no arrears left has its open tasks closed as cleared.
 *  4. A reminder or final notice goes out through the kernel `notify()` (SMS while Communications is licensed) and
 *     completes its task; when it cannot (no phone, Communications off) the task stays open for the office.
 *  5. Commitments: unpaid installments past grace default their commitment, paid ones complete.
 * A dry run computes the same answer and writes nothing.
 */

export interface EvaluateOptions {
  trigger: EvaluationTrigger;
  /** The day to evaluate for; default today in the organization's time zone. */
  asOf?: string | undefined;
  dryRun?: boolean | undefined;
}

export interface HitView {
  accountId: string;
  stageKey: string;
  stageName: string;
  action: Stage["action"];
  daysOverdue: number;
  overdue: bigint;
  includesImported: boolean;
  /** What the run did (or would do): raise a task, keep the open one, or wait out the repeat-after period. */
  disposition: "create" | "open" | "wait";
}

export interface EvaluationResult {
  runId: string | null;
  asOf: string;
  dryRun: boolean;
  accountsWithArrears: number;
  accountsAtStage: number;
  created: number;
  alreadyOpen: number;
  waiting: number;
  superseded: number;
  cleared: number;
  noticesSent: number;
  noticesHeld: number;
  commitments: CommitmentCheck;
  hits: HitView[];
}

const PAGE = 2000;
const HIT_CAP = 500;

/** Arrears facts for the rules: native only, or native plus imported when the organization chose so. */
export async function gatherFacts(tx: Transaction, asOf: string, includeImported: boolean, accountIds?: readonly string[]): Promise<{ facts: ArrearsFact[]; importedOf: Map<string, boolean>; total: number }> {
  const facts: ArrearsFact[] = [];
  const importedOf = new Map<string, boolean>();
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const page = await overdueArrears(tx, { asOf, after, limit: PAGE, ...(accountIds ? { accountIds } : {}) });
    for (const row of page) {
      total += 1;
      let overdue = row.nativeOverdue;
      let oldest = row.nativeOldestDueOn;
      let imported = false;
      if (includeImported && row.importedBalance > 0n && row.importedOldestDueOn) {
        overdue += row.importedBalance;
        oldest = oldest && oldest <= row.importedOldestDueOn ? oldest : row.importedOldestDueOn;
        imported = true;
      }
      if (overdue > 0n && oldest) {
        facts.push({ accountId: row.accountId, categoryId: row.categoryId, overdue, oldestDueOn: oldest });
        importedOf.set(row.accountId, imported);
      }
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1]!.accountId;
  }
  return { facts, importedOf, total };
}

const NOTICE_TEMPLATES = { reminder: "collections.reminder", final_notice: "collections.final_notice" } as const;

async function sendNotice(env: ActionEnv, task: TaskRow, stage: Stage, contact: AccountContact | undefined, currency: string): Promise<boolean> {
  const template = stage.template ?? NOTICE_TEMPLATES[stage.action as keyof typeof NOTICE_TEMPLATES];
  const result = await notify(env.tx, env.organizationId, {
    to: contact?.phone ? { phone: contact.phone } : {},
    channels: ["sms"],
    topic: `collections.${stage.action}`,
    template,
    title: stage.name,
    data: { name: contact?.customerName ?? "", accountNumber: contact?.number ?? "", amount: toDecimalString({ amountMinor: task.overdueAmount, currency }), currency, daysOverdue: task.daysOverdue, stage: stage.name, purpose: stage.action === "final_notice" ? "disconnection_notice" : "reminder" },
    dedupeKey: `collections:${task.id}`,
  });
  if (result.sent.includes("sms")) {
    await moveTask(env, task.id, { kind: "completed", outcome: "no_action", note: "Notice sent by SMS" });
    return true;
  }
  await moveTask(env, task.id, { kind: "noted", note: contact?.phone ? "The SMS could not be sent (Communications is not available); send the notice another way" : "No usable phone number; send the notice another way" });
  return false;
}

export async function runEvaluation(env: ActionEnv, options: EvaluateOptions): Promise<EvaluationResult> {
  const { tx } = env;
  const dryRun = options.dryRun ?? false;
  const rules = (await readSetting(tx, rulesSetting)).value;
  const includeImported = (await readSetting(tx, includeImportedSetting)).value.enabled;
  const asOf = options.asOf ?? (await todayOf(tx));

  const { facts, importedOf, total } = await gatherFacts(tx, asOf, includeImported);
  const hits = evaluateAll(rules.stages, facts, asOf);
  const factOf = new Map(facts.map((f) => [f.accountId, f]));

  // Open tasks (all accounts: the set is small, one per account and stage at most).
  const openTasks = (await tx.select().from(collectionTask).where(inArray(collectionTask.status, ["open", "in_progress"]))).filter((t) => isOpen(t.status));
  const openByKey = new Map(openTasks.map((t) => [`${t.accountId}:${t.stageKey}`, t]));
  const closed = await mapInChunks([...hits.keys()], (c) => lastClosed(tx, c));
  const timeZone = await organizationTimeZone(tx);
  const stageByKey = new Map<string, Stage>();
  for (const s of rules.stages) if (!stageByKey.has(s.key) || s.categoryIds.length === 0) stageByKey.set(s.key, s);

  const result: EvaluationResult = {
    runId: null,
    asOf,
    dryRun,
    accountsWithArrears: total,
    accountsAtStage: hits.size,
    created: 0,
    alreadyOpen: 0,
    waiting: 0,
    superseded: 0,
    cleared: 0,
    noticesSent: 0,
    noticesHeld: 0,
    commitments: { checked: 0, defaulted: 0, completed: 0 },
    hits: [],
  };

  // ---- plan ----
  const toCreate: { hit: StageHit; fact: ArrearsFact }[] = [];
  for (const [accountId, hit] of hits) {
    const fact = factOf.get(accountId)!;
    let disposition: HitView["disposition"] = "create";
    if (openByKey.has(`${accountId}:${hit.stage.key}`)) {
      disposition = "open";
      result.alreadyOpen += 1;
    } else {
      const last = closed.get(`${accountId}:${hit.stage.key}`);
      if (last && last.outcome !== "cleared" && last.outcome !== "superseded" && addDays(todayIn(timeZone, last.closedAt), hit.stage.repeatAfterDays) > asOf) {
        disposition = "wait";
        result.waiting += 1;
      } else {
        toCreate.push({ hit, fact });
        result.created += 1;
      }
    }
    if (result.hits.length < HIT_CAP) {
      result.hits.push({ accountId, stageKey: hit.stage.key, stageName: hit.stage.name, action: hit.stage.action, daysOverdue: hit.daysOverdue, overdue: fact.overdue, includesImported: importedOf.get(accountId) ?? false, disposition });
    }
  }
  const toClose: { task: TaskRow; why: "cleared" | "superseded" }[] = [];
  for (const task of openTasks) {
    const hit = hits.get(task.accountId);
    if (!hit) {
      toClose.push({ task, why: "cleared" });
      result.cleared += 1;
    } else if ((task.action === "reminder" || task.action === "final_notice") && task.stageKey !== hit.stage.key) {
      const old = stageByKey.get(task.stageKey);
      if (old && old.minDaysOverdue < hit.stage.minDaysOverdue) {
        toClose.push({ task, why: "superseded" });
        result.superseded += 1;
      }
    }
  }

  if (dryRun) {
    return result;
  }

  // ---- execute ----
  result.commitments = await checkCommitments(env, asOf);
  // The run row is insert-only, so it records what was planned; notices (sent or held) are on the tasks.
  const summary = { accountsWithArrears: result.accountsWithArrears, accountsAtStage: result.accountsAtStage, created: result.created, alreadyOpen: result.alreadyOpen, waiting: result.waiting, superseded: result.superseded, cleared: result.cleared, commitments: result.commitments };
  const runId = randomUUID();
  result.runId = runId;
  await tx.insert(collectionRun).values({ id: runId, organizationId: env.organizationId, asOf, trigger: options.trigger, actorUserId: env.actor.userId, summary });

  for (const { task, why } of toClose) {
    await moveTask(env, task.id, { kind: "cancelled", outcome: why, note: why === "cleared" ? "Arrears cleared or no longer counted" : "A later stage took over" });
  }
  if (toCreate.length) {
    const contacts = await mapInChunks(toCreate.filter((c) => c.hit.stage.action === "reminder" || c.hit.stage.action === "final_notice").map((c) => c.fact.accountId), (c) => accountContacts(tx, c));
    const currency = await organizationCurrencyOf(tx);
    for (const { hit, fact } of toCreate) {
      const task = await createTask(env, {
        accountId: fact.accountId,
        stageKey: hit.stage.key,
        stageName: hit.stage.name,
        action: hit.stage.action,
        overdueAmount: fact.overdue,
        daysOverdue: hit.daysOverdue,
        oldestDueOn: fact.oldestDueOn!,
        includesImported: importedOf.get(fact.accountId) ?? false,
        runId,
      });
      if (!task) {
        result.created -= 1;
        result.alreadyOpen += 1;
        continue;
      }
      if (hit.stage.action === "reminder" || hit.stage.action === "final_notice") {
        if (await sendNotice(env, task, hit.stage, contacts.get(fact.accountId), currency)) result.noticesSent += 1;
        else result.noticesHeld += 1;
      }
    }
  }
  await env.audit({
    action: "collections.run",
    subjectType: "collections_run",
    subjectId: runId,
    after: { trigger: options.trigger, asOf, created: result.created, cleared: result.cleared, superseded: result.superseded, noticesSent: result.noticesSent, noticesHeld: result.noticesHeld, commitments: result.commitments },
  });
  return result;
}
