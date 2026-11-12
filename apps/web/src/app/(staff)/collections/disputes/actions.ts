"use server";

import { redirect } from "next/navigation";
import { runAction } from "@/data/run-action";
import { getSession } from "@/data/session";
import { decisionFromForm, type DecisionForm } from "@/lib/collections-money-view";
import { optionalText } from "@/lib/optional-text";

/*
 * Server actions for the Disputes screens (D-04). The procedures check licence, `collections:manage` and the rules of
 * the case's status; a refusal comes back as the dialog's message. Steps that can be retried carry the id their dialog
 * minted, so a repeat replays.
 */

export async function openDisputeAction(input: { id: string; accountId: string; billDocumentId: string; period: string; summary: string; complaintId: string; disagreementId: string }) {
  if (!input.summary.trim()) return { error: "Say what the customer disputes" } as const;
  if (input.period.trim() && !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.period.trim())) return { error: "Write the period as YYYY-MM, for example 2026-03" } as const;
  const result = await runAction((api) =>
    api.collections.disputes
      .open({
        id: input.id,
        accountId: input.accountId,
        summary: input.summary.trim(),
        ...(input.billDocumentId ? { billDocumentId: input.billDocumentId } : {}),
        ...optionalText("period", input.period),
        ...(input.complaintId ? { complaintId: input.complaintId } : {}),
        ...(input.disagreementId ? { disagreementId: input.disagreementId } : {}),
      })
      .then((d) => ({ id: d.id })),
  );
  // Take the person to the case. redirect throws, so it stays outside runAction's try.
  if (result.error === null) redirect(`/collections/disputes/${result.data.id}`);
  return result;
}

export async function linkDisputeAction(input: { id: string; complaintId: string; disagreementId: string; eventId: string }) {
  if (!input.complaintId && !input.disagreementId) return { error: "Choose a complaint or a reading disagreement" } as const;
  return runAction((api) =>
    api.collections.disputes
      .link({ id: input.id, eventId: input.eventId, ...(input.complaintId ? { complaintId: input.complaintId } : {}), ...(input.disagreementId ? { disagreementId: input.disagreementId } : {}) })
      .then(() => null),
  );
}

export async function noteDisputeAction(input: { id: string; note: string; eventId: string }) {
  if (!input.note.trim()) return { error: "Write the note first" } as const;
  return runAction((api) => api.collections.disputes.note({ id: input.id, note: input.note.trim(), eventId: input.eventId }).then(() => null));
}

export async function cancelDisputeAction(input: { id: string; note: string; eventId: string }) {
  if (!input.note.trim()) return { error: "Say why" } as const;
  return runAction((api) => api.collections.disputes.cancel({ id: input.id, note: input.note.trim(), eventId: input.eventId }).then(() => null));
}

export const requestInspectionAction = async (id: string) => runAction((api) => api.collections.disputes.requestInspection({ id }).then(() => null));

export async function recordFindingAction(input: { id: string; eventId: string; finding: string; meterCondition: string; meterReading: string; evidence: string }) {
  if (!input.finding.trim()) return { error: "Record the finding" } as const;
  const condition = (["working", "faulty", "missing", "not_inspected"] as const).find((c) => c === input.meterCondition) ?? "not_inspected";
  return runAction((api) =>
    api.collections.disputes
      .recordFinding({ id: input.id, eventId: input.eventId, finding: input.finding.trim(), meterCondition: condition, ...optionalText("meterReading", input.meterReading), ...optionalText("evidence", input.evidence) })
      .then(() => null),
  );
}

/** The decision form is checked again here with the same rules the dialog used; the API then checks the caps and the basis. */
export async function decideDisputeAction(input: { id: string; eventId: string; form: DecisionForm }) {
  const { organization } = await getSession();
  const built = decisionFromForm(input.form, organization.settings.currency);
  if (!built.ok) return { error: built.problems.join(". ") } as const;
  const d = built.value;
  return runAction((api) =>
    api.collections.disputes
      .decide({
        id: input.id,
        eventId: input.eventId,
        outcome: d.outcome,
        note: d.note,
        ...(d.reasonCode ? { reasonCode: d.reasonCode } : {}),
        ...(d.rebate ? { rebate: d.rebate } : {}),
        ...(d.billId ? { basis: { documentId: d.billId } } : {}),
      })
      .then((r) => ({ status: r.status })),
  );
}

/** A failed posting does not throw: the API logs it and answers `posted: false` with the reason, which the dialog shows. */
export const retryRebateAction = async (id: string) => runAction((api) => api.collections.disputes.retryRebate({ id }).then((r) => ({ posted: r.posted, error: "error" in r ? r.error : null })));
