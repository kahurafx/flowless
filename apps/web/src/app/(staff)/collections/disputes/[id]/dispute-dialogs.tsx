"use client";

import { DISPUTE_OUTCOMES, type DisputeOutcome } from "@flowless/shared-types";
import { ClipboardCheckIcon, GavelIcon, LinkIcon, MessageSquareIcon, RotateCwIcon, SearchCheckIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DISPUTE_OUTCOME_LABELS, METER_CONDITIONS, REBATE_REASONS, type DecisionForm } from "@/lib/collections-money-view";
import { cancelDisputeAction, decideDisputeAction, linkDisputeAction, noteDisputeAction, recordFindingAction, requestInspectionAction, retryRebateAction } from "../actions";

/* Every dialog mints the id of its step on each opening, so a retried submit replays instead of repeating the step. */
const mint = () => crypto.randomUUID();

export function NoteDialog({ id }: { id: string }) {
  const [note, setNote] = useState("");
  const [eventId, setEventId] = useState(mint);
  return (
    <ActionDialog
      label="Add a note"
      icon={<MessageSquareIcon />}
      title="Add a note to the case"
      description="Notes are for colleagues; the customer does not see them."
      submitLabel="Add note"
      success="Note added"
      canSubmit={note.trim().length > 0}
      onOpen={() => {
        setNote("");
        setEventId(mint());
      }}
      onSubmit={() => noteDisputeAction({ id, note, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor="dispute-note">Note</Label>
        <Textarea id="dispute-note" value={note} onChange={(e) => setNote(e.target.value)} rows={4} maxLength={500} />
      </div>
    </ActionDialog>
  );
}

export function CancelDialog({ id }: { id: string }) {
  const [note, setNote] = useState("");
  const [eventId, setEventId] = useState(mint);
  return (
    <ActionDialog
      label="Cancel the case"
      icon={<XIcon />}
      title="Cancel this dispute"
      description="Use this when the case was opened by mistake or the customer withdrew it. A cancelled case is final; the account is no longer held off the disconnection list because of it."
      submitLabel="Cancel the case"
      variant="destructive"
      success="Case cancelled"
      canSubmit={note.trim().length > 0}
      onOpen={() => {
        setNote("");
        setEventId(mint());
      }}
      onSubmit={() => cancelDisputeAction({ id, note, eventId })}
    >
      <div className="grid gap-2">
        <Label htmlFor="cancel-note">Why</Label>
        <Textarea id="cancel-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={500} />
      </div>
    </ActionDialog>
  );
}

export function LinkDialog({ id, complaints, disagreements }: { id: string; complaints: { id: string; label: string }[]; disagreements: { id: string; label: string }[] }) {
  const [complaintId, setComplaintId] = useState("");
  const [disagreementId, setDisagreementId] = useState("");
  const [eventId, setEventId] = useState(mint);
  return (
    <ActionDialog
      label="Link a record"
      icon={<LinkIcon />}
      title="Link a complaint or a reading disagreement"
      description="Shows where the case came from. A linked complaint is told which case carries it."
      submitLabel="Link"
      success="Linked"
      canSubmit={complaintId !== "" || disagreementId !== ""}
      onOpen={() => {
        setComplaintId("");
        setDisagreementId("");
        setEventId(mint());
      }}
      onSubmit={() => linkDisputeAction({ id, complaintId, disagreementId, eventId })}
    >
      {complaints.length > 0 && (
        <div className="grid gap-2">
          <Label htmlFor="link-complaint">Portal complaint of this account</Label>
          <FieldSelect id="link-complaint" value={complaintId} onChange={setComplaintId} options={complaints.map((c) => ({ value: c.id, label: c.label }))} placeholder="Choose a complaint" none="None" />
        </div>
      )}
      {disagreements.length > 0 && (
        <div className="grid gap-2">
          <Label htmlFor="link-disagreement">Open reading disagreement of this account</Label>
          <FieldSelect id="link-disagreement" value={disagreementId} onChange={setDisagreementId} options={disagreements.map((c) => ({ value: c.id, label: c.label }))} placeholder="Choose a disagreement" none="None" />
        </div>
      )}
    </ActionDialog>
  );
}

export function InspectionDialog({ id, workOrdersLicensed }: { id: string; workOrdersLicensed: boolean }) {
  return (
    <ActionDialog
      label="Request an inspection"
      icon={<SearchCheckIcon />}
      title="Request an inspection"
      description={
        workOrdersLicensed
          ? "A dispute inspection job is raised for the account's service point. The crew takes photos, records the position and writes the finding; the finding appears on this case when the job is approved. You cannot decide the case until it does."
          : "Work Orders is not licensed here, so no job can be raised. Record the finding yourself instead."
      }
      submitLabel="Raise the job"
      success="Inspection requested"
      canSubmit={workOrdersLicensed}
      onSubmit={() => requestInspectionAction(id)}
    />
  );
}

export function FindingDialog({ id }: { id: string }) {
  const [finding, setFinding] = useState("");
  const [condition, setCondition] = useState("not_inspected");
  const [reading, setReading] = useState("");
  const [evidence, setEvidence] = useState("");
  const [eventId, setEventId] = useState(mint);
  return (
    <ActionDialog
      label="Record a finding"
      icon={<ClipboardCheckIcon />}
      title="Record the finding by hand"
      description="For a visit that was not a job, or when Work Orders is off. It counts the same as a job's finding for deciding the case."
      submitLabel="Record"
      success="Finding recorded"
      canSubmit={finding.trim().length > 0}
      onOpen={() => {
        setFinding("");
        setCondition("not_inspected");
        setReading("");
        setEvidence("");
        setEventId(mint());
      }}
      onSubmit={() => recordFindingAction({ id, eventId, finding, meterCondition: condition, meterReading: reading, evidence })}
    >
      <div className="grid gap-2">
        <Label htmlFor="finding-text">What was found</Label>
        <Textarea id="finding-text" value={finding} onChange={(e) => setFinding(e.target.value)} rows={4} maxLength={2000} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="finding-condition">Meter condition</Label>
          <FieldSelect id="finding-condition" value={condition} onChange={setCondition} options={METER_CONDITIONS} placeholder="Choose" />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="finding-reading">Meter reading (optional)</Label>
          <Input id="finding-reading" value={reading} onChange={(e) => setReading(e.target.value)} maxLength={40} inputMode="numeric" />
        </div>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="finding-evidence">Where the evidence is kept (optional)</Label>
        <Input id="finding-evidence" value={evidence} onChange={(e) => setEvidence(e.target.value)} maxLength={1000} />
        <span className="text-xs text-muted-foreground">A file number or a note. Photos are only held by an inspection job.</span>
      </div>
    </ActionDialog>
  );
}

const OUTCOME_HINTS: Record<DisputeOutcome, string> = {
  upheld: "The customer is right. The whole bill is credited unless you state an amount or percent below.",
  partly: "The customer is partly right. State how much is credited, less than the whole bill.",
  rejected: "The bill stands. The case closes with no credit.",
};

export function DecideDialog({ id, currency, caps, bills }: { id: string; currency: string; caps: { percent: string; amount: string | null } | null; bills: { id: string; label: string }[] | null }) {
  const [form, setForm] = useState<DecisionForm>({ outcome: "", billId: "", rebate: { mode: "whole", value: "" }, reasonCode: "", note: "" });
  const [eventId, setEventId] = useState(mint);
  const money = form.outcome !== "" && form.outcome !== "rejected";
  const modes = form.outcome === "partly" ? [{ value: "amount", label: "An amount" }, { value: "percent", label: "A percent of the bill" }] : [{ value: "whole", label: "The whole bill" }, { value: "amount", label: "An amount" }, { value: "percent", label: "A percent of the bill" }];
  const mode = form.outcome === "partly" && form.rebate.mode === "whole" ? "amount" : form.rebate.mode;
  return (
    <ActionDialog
      label="Decide"
      icon={<GavelIcon />}
      variant="default"
      title="Decide the dispute"
      description="A rebate is sent for approval; the credit note is posted only after the last level approves."
      submitLabel={form.outcome === "rejected" ? "Reject and close" : "Decide"}
      success={form.outcome === "rejected" ? "Case closed" : "Sent for approval"}
      canSubmit={form.outcome !== "" && (form.outcome === "rejected" || bills === null || form.billId !== "")}
      onOpen={() => {
        setForm({ outcome: "", billId: "", rebate: { mode: "whole", value: "" }, reasonCode: "", note: "" });
        setEventId(mint());
      }}
      onSubmit={() => decideDisputeAction({ id, eventId, form: { ...form, rebate: { ...form.rebate, mode } } })}
    >
      <div className="grid gap-2">
        <Label htmlFor="decide-outcome">Outcome</Label>
        <FieldSelect
          id="decide-outcome"
          value={form.outcome}
          onChange={(v) => setForm({ ...form, outcome: DISPUTE_OUTCOMES.find((o) => o === v) ?? "", rebate: { mode: v === "partly" ? "amount" : "whole", value: "" } })}
          options={DISPUTE_OUTCOMES.map((o) => ({ value: o, label: DISPUTE_OUTCOME_LABELS[o] }))}
          placeholder="Choose an outcome"
        />
        {form.outcome !== "" && <span className="text-xs text-muted-foreground">{OUTCOME_HINTS[form.outcome]}</span>}
      </div>
      {money && (
        <>
          {bills !== null && (
            <div className="grid gap-2">
              <Label htmlFor="decide-bill">Bill the rebate is taken from</Label>
              <FieldSelect id="decide-bill" value={form.billId} onChange={(v) => setForm({ ...form, billId: v })} options={bills.map((b) => ({ value: b.id, label: b.label }))} placeholder="Choose a bill" />
              <span className="text-xs text-muted-foreground">This case names no bill, so the credit note needs one to correct.</span>
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="decide-mode">Rebate</Label>
            <FieldSelect id="decide-mode" value={mode} onChange={(v) => setForm({ ...form, rebate: { mode: v === "amount" || v === "percent" ? v : "whole", value: "" } })} options={modes} placeholder="Choose" />
          </div>
          {mode !== "whole" && (
            <div className="grid gap-2">
              <Label htmlFor="decide-value">{mode === "amount" ? `Amount (${currency})` : "Percent of the bill"}</Label>
              <Input id="decide-value" value={form.rebate.value} onChange={(e) => setForm({ ...form, rebate: { ...form.rebate, value: e.target.value } })} inputMode="decimal" className="w-40" aria-describedby="decide-caps" />
            </div>
          )}
          <p id="decide-caps" className="text-xs text-muted-foreground">
            {caps ? `Limits in force: at most ${caps.percent}% of the bill${caps.amount ? ` and ${caps.amount} ${currency}` : ""}.` : "The organization's rebate limits apply."} A rebate over a limit is refused, not reduced.
          </p>
          <div className="grid gap-2">
            <Label htmlFor="decide-reason">Reason for the rebate</Label>
            <FieldSelect id="decide-reason" value={form.reasonCode} onChange={(v) => setForm({ ...form, reasonCode: v })} options={REBATE_REASONS} placeholder="Choose a reason" />
          </div>
        </>
      )}
      <div className="grid gap-2">
        <Label htmlFor="decide-note">Why</Label>
        <Textarea id="decide-note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} rows={3} maxLength={2000} />
      </div>
    </ActionDialog>
  );
}

export function RetryRebateButton({ id }: { id: string }) {
  return (
    <ActionDialog
      label="Post the credit note again"
      icon={<RotateCwIcon />}
      variant="default"
      title="Post the credit note again"
      description="The rebate is approved but the credit note was not posted. Fix the cause shown above first (for example a missing invoice type), then try again."
      submitLabel="Try again"
      success="Credit note posted"
      onSubmit={async () => {
        const result = await retryRebateAction(id);
        if (result.error !== null) return { error: result.error };
        return result.data.posted ? { error: null } : { error: result.data.error ?? "The credit note could not be posted" };
      }}
    />
  );
}
