"use client";

import { BanIcon, PlayIcon, PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { CampaignOptions } from "@/data/communications";
import { cancelCampaignAction, createCampaignAction, runCampaignAction } from "../actions";

/** N-03: prepares a campaign. The expected accounts are fixed now from Billing's cycle or Metering's snapshot. */
export function CreateCampaignDialog({ options }: { options: CampaignOptions }) {
  const router = useRouter();
  const kinds = [
    ...(options.billing ? [{ value: "bill_ready", label: "Bill ready, for a billing cycle" }] : []),
    ...(options.metering ? [{ value: "reading_reminder", label: "Reading reminder, for a route" }] : []),
  ];
  const [kind, setKind] = useState<string>(kinds[0]?.value ?? "");
  const [name, setName] = useState("");
  const [cycleId, setCycleId] = useState("");
  const [routeId, setRouteId] = useState("");
  const [cycleDate, setCycleDate] = useState("");
  return (
    <ActionDialog
      label="New campaign"
      icon={<PlusIcon />}
      variant="default"
      title="Prepare a campaign"
      description="Preparing fixes the list of accounts expected to be messaged. Nothing is sent until you run it."
      submitLabel="Prepare campaign"
      success="Campaign prepared"
      canSubmit={name.trim() !== "" && (kind === "bill_ready" ? cycleId !== "" : routeId !== "" && cycleDate !== "")}
      onOpen={() => {
        setName("");
        setCycleId("");
        setRouteId("");
        setCycleDate("");
      }}
      onSubmit={async () => {
        const result = await createCampaignAction({ kind: kind === "reading_reminder" ? "reading_reminder" : "bill_ready", name, cycleId, routeId, cycleDate });
        if (result.error === null) router.push(`/communications/campaigns/${result.data.id}`);
        return { error: result.error };
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="camp-kind">Kind</Label>
        <FieldSelect id="camp-kind" value={kind} onChange={setKind} options={kinds} placeholder="Choose" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="camp-name">Name</Label>
        <Input id="camp-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
      </div>
      {kind === "bill_ready" ? (
        <div className="grid gap-2">
          <Label htmlFor="camp-cycle">Billing cycle</Label>
          <FieldSelect id="camp-cycle" value={cycleId} onChange={setCycleId} options={options.cycles} placeholder="Choose a cycle" />
        </div>
      ) : (
        <>
          <div className="grid gap-2">
            <Label htmlFor="camp-route">Route</Label>
            <FieldSelect id="camp-route" value={routeId} onChange={setRouteId} options={options.routes} placeholder="Choose a route" />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="camp-date">Cycle date</Label>
            <Input id="camp-date" type="date" value={cycleDate} onChange={(e) => setCycleDate(e.target.value)} className="w-48" />
            <p className="text-xs text-muted-foreground">The day of the route&apos;s reading snapshot.</p>
          </div>
        </>
      )}
    </ActionDialog>
  );
}

/** N-03: queues a run. Running again sends nothing twice; it only reaches accounts that have no message yet. */
export function RunCampaignButton({ campaignId, again }: { campaignId: string; again: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      disabled={pending}
      variant={again ? "outline" : "default"}
      onClick={() =>
        start(async () => {
          const result = await runCampaignAction(campaignId);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Run queued. Reload in a moment to see the counts.");
            router.refresh();
          }
        })
      }
    >
      <PlayIcon />
      {again ? "Run again" : "Run campaign"}
    </Button>
  );
}

export function CancelCampaignButton({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await cancelCampaignAction(campaignId);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Campaign cancelled");
            router.refresh();
          }
        })
      }
    >
      <BanIcon />
      Cancel campaign
    </Button>
  );
}
