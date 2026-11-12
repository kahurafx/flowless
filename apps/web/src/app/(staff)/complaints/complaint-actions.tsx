"use client";

import { LinkIcon, MessageSquareIcon, UserRoundPlusIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { ComplaintStatus } from "@flowless/shared-types";
import { COMPLAINT_STATUS_LABELS, complaintMoveRules } from "@/lib/portal-view";
import { assignComplaintAction, linkComplaintCaseAction, moveComplaintAction, respondComplaintAction } from "../portal-admin/actions";

export function AssignDialog({ id, current, people, myId }: { id: string; current: string | null; people: { id: string; name: string }[]; myId: string }) {
  const [userId, setUserId] = useState(current ?? "");
  return (
    <ActionDialog
      label={current ? "Reassign" : "Assign"}
      icon={<UserRoundPlusIcon />}
      title="Assign this complaint"
      description="The person gets the complaint's exception in their queue. Leave it empty to return it to the team queue."
      submitLabel="Save"
      success="Assignment saved"
      onOpen={() => setUserId(current ?? "")}
      onSubmit={() => assignComplaintAction({ id, userId: userId || null })}
    >
      <div className="grid gap-2">
        <Label htmlFor="assign-to">Assign to</Label>
        <FieldSelect id="assign-to" value={userId} onChange={setUserId} options={people.map((p) => ({ value: p.id, label: p.id === myId ? `${p.name} (me)` : p.name }))} placeholder="Team queue" none="Team queue" />
      </div>
    </ActionDialog>
  );
}

/** Links an open dispute case of the complaint's account (`portal.complaintDesk.linkCase`, kind "dispute"). */
export function LinkDisputeDialog({ id, disputes }: { id: string; disputes: { id: string; reference: string; billNumber: string | null; period: string | null }[] }) {
  const [ref, setRef] = useState("");
  return (
    <ActionDialog
      label="Link a dispute case"
      icon={<LinkIcon />}
      title="Link a dispute case"
      description="Shows on the complaint which case carries it on. Only open cases of this account are offered."
      submitLabel="Link"
      success="Dispute case linked"
      canSubmit={ref !== ""}
      onOpen={() => setRef("")}
      onSubmit={() => linkComplaintCaseAction({ complaintId: id, ref })}
    >
      <div className="grid gap-2">
        <Label htmlFor="link-dispute">Dispute case</Label>
        <FieldSelect id="link-dispute" value={ref} onChange={setRef} options={disputes.map((d) => ({ value: d.reference, label: `${d.reference} · ${d.billNumber ? `bill ${d.billNumber}` : d.period ? `period ${d.period}` : "the account"}` }))} placeholder="Choose a case" />
      </div>
    </ActionDialog>
  );
}

export function RespondDialog({ id }: { id: string }) {
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  return (
    <ActionDialog
      label="Reply or add a note"
      icon={<MessageSquareIcon />}
      variant="default"
      title="Reply or add a note"
      description={internal ? "An internal note is for colleagues. The customer does not see it and is not messaged." : "The customer sees this reply in the portal and is sent it by SMS."}
      submitLabel={internal ? "Add note" : "Send reply"}
      success={internal ? "Note added" : "Reply sent"}
      canSubmit={body.trim().length >= 3}
      onOpen={() => {
        setBody("");
        setInternal(false);
      }}
      onSubmit={() => respondComplaintAction({ id, body, internal })}
    >
      <div className="flex items-start gap-3">
        <Checkbox id="internal-note" className="mt-0.5" checked={internal} onCheckedChange={(v) => setInternal(v === true)} />
        <Label htmlFor="internal-note">Internal note (the customer will not see it)</Label>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="reply-body">{internal ? "Note" : "Reply to the customer"}</Label>
        <Textarea id="reply-body" value={body} onChange={(e) => setBody(e.target.value)} rows={5} maxLength={2000} />
      </div>
    </ActionDialog>
  );
}

export function MoveDialog({ id, to }: { id: string; to: ComplaintStatus }) {
  const rules = complaintMoveRules(to);
  const [body, setBody] = useState("");
  return (
    <ActionDialog
      label={rules.verb}
      variant={to === "resolved" ? "default" : "outline"}
      title={`${rules.verb}: ${COMPLAINT_STATUS_LABELS[to].toLowerCase()}`}
      description={rules.needsText ? "Tell the customer what was done. They see this and are sent it by SMS." : "You may add a message. The customer is told the new status."}
      submitLabel={rules.verb}
      success={`Complaint ${COMPLAINT_STATUS_LABELS[to].toLowerCase()}`}
      canSubmit={!rules.needsText || body.trim().length >= 3}
      onOpen={() => setBody("")}
      onSubmit={() => moveComplaintAction({ id, status: to, body })}
    >
      <div className="grid gap-2">
        <Label htmlFor="move-body">{rules.needsText ? "What was done" : "Message (optional)"}</Label>
        <Textarea id="move-body" value={body} onChange={(e) => setBody(e.target.value)} rows={4} maxLength={2000} />
      </div>
    </ActionDialog>
  );
}
