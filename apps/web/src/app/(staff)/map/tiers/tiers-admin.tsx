"use client";

import { CheckCheckIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { AssetPicker } from "@/components/asset-picker";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWhen } from "@/lib/dates";
import { createSubnetwork, createTier, deleteSubnetwork, deleteTier, updateSubnetwork, updateTier, validateSubnetwork } from "./actions";

export interface TierRow {
  id: string;
  name: string;
  order: number;
  subnetworks: number;
  dmas: number;
}
export interface SubnetworkRow {
  id: string;
  name: string;
  tierId: string;
  tierName: string | null;
  controllerNodeId: string;
  controllerName: string | null;
  lastValidatedAt: Date | null;
}
export interface ControllerChoice {
  id: string;
  label: string;
}

interface Props {
  tiers: TierRow[];
  subnetworks: SubnetworkRow[];
  controllers: ControllerChoice[];
  canConfigure: boolean;
  locale: string;
  timeZone: string;
}

/** Tiers and subnetworks (G-01, G-03). Read-only unless the member holds `gis:configure`; the procedures enforce it. */
export function TiersAdmin({ tiers, subnetworks, controllers, canConfigure, locale, timeZone }: Props) {
  return (
    <div className="grid gap-8">
      <section aria-labelledby="tiers-title" className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="tiers-title" className="text-base font-semibold">
              Tiers
            </h2>
            <p className="text-sm text-muted-foreground">The levels of the network. Order 1 is the top (transmission); higher numbers sit further down.</p>
          </div>
          {canConfigure && <TierDialog />}
        </div>
        <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Tiers" tabIndex={0}>
          <Table>
            <caption className="sr-only">Network tiers, top first</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead scope="col" className="text-right">Order</TableHead>
                <TableHead scope="col">Name</TableHead>
                <TableHead scope="col" className="text-right">Subnetworks</TableHead>
                <TableHead scope="col" className="text-right">DMAs</TableHead>
                {canConfigure && (
                  <TableHead scope="col">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {tiers.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={canConfigure ? 5 : 4} className="h-20 text-center text-muted-foreground">
                    No tiers yet.{canConfigure ? " Add the first one." : ""}
                  </TableCell>
                </TableRow>
              ) : (
                tiers.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell className="text-right tabular">{t.order}</TableCell>
                    <TableCell className="font-medium">{t.name}</TableCell>
                    <TableCell className="text-right tabular">{t.subnetworks}</TableCell>
                    <TableCell className="text-right tabular">{t.dmas}</TableCell>
                    {canConfigure && (
                      <TableCell>
                        <div className="flex justify-end gap-2">
                          <TierDialog tier={t} />
                          <ActionDialog
                            label="Delete"
                            variant="destructive"
                            icon={<Trash2Icon />}
                            title={`Delete ${t.name}`}
                            description="A tier that anything has ever pointed at cannot be deleted, only renamed or re-ordered."
                            submitLabel="Delete"
                            success="Tier deleted"
                            onSubmit={() => deleteTier(t.id)}
                          />
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      <section aria-labelledby="subs-title" className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="subs-title" className="text-base font-semibold">
              Subnetworks
            </h2>
            <p className="text-sm text-muted-foreground">Each is anchored on a controller (a reservoir, pumping station, valve or meter). Its members are traced from it live; checking one stamps when you last looked.</p>
          </div>
          {canConfigure && tiers.length > 0 && <SubnetworkDialog tiers={tiers} controllers={controllers} />}
        </div>
        <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Subnetworks" tabIndex={0}>
          <Table>
            <caption className="sr-only">Subnetworks</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead scope="col">Name</TableHead>
                <TableHead scope="col">Tier</TableHead>
                <TableHead scope="col">Controller</TableHead>
                <TableHead scope="col">Last checked</TableHead>
                {canConfigure && (
                  <TableHead scope="col">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {subnetworks.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={canConfigure ? 5 : 4} className="h-20 text-center text-muted-foreground">
                    No subnetworks yet.
                  </TableCell>
                </TableRow>
              ) : (
                subnetworks.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell>{s.tierName ?? "-"}</TableCell>
                    <TableCell>{s.controllerName ?? "A node"}</TableCell>
                    <TableCell className="tabular whitespace-nowrap">{s.lastValidatedAt ? formatWhen(s.lastValidatedAt, locale, timeZone) : <span className="text-muted-foreground">Never</span>}</TableCell>
                    {canConfigure && (
                      <TableCell>
                        <div className="flex flex-wrap justify-end gap-2">
                          <Check subnetwork={s} />
                          <SubnetworkDialog tiers={tiers} controllers={controllers} subnetwork={s} />
                          <ActionDialog
                            label="Delete"
                            variant="destructive"
                            icon={<Trash2Icon />}
                            title={`Delete ${s.name}`}
                            description="The subnetwork's configuration is removed. The network itself is not touched."
                            submitLabel="Delete"
                            success="Subnetwork deleted"
                            onSubmit={() => deleteSubnetwork(s.id)}
                          />
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>
    </div>
  );
}

function TierDialog({ tier }: { tier?: TierRow }) {
  const [name, setName] = useState(tier?.name ?? "");
  const [order, setOrder] = useState(tier ? String(tier.order) : "");
  const orderNumber = Number(order);
  const valid = name.trim() !== "" && Number.isInteger(orderNumber) && orderNumber >= 1 && orderNumber <= 100;
  const changed = !tier || name.trim() !== tier.name || orderNumber !== tier.order;
  return (
    <ActionDialog
      label={tier ? "Edit" : "New tier"}
      variant={tier ? "outline" : "default"}
      icon={tier ? <PencilIcon /> : <PlusIcon />}
      title={tier ? `Edit ${tier.name}` : "New tier"}
      submitLabel="Save"
      success={tier ? "Tier saved" : "Tier added"}
      canSubmit={valid && changed}
      onOpen={() => {
        setName(tier?.name ?? "");
        setOrder(tier ? String(tier.order) : "");
      }}
      onSubmit={() => (tier ? updateTier({ id: tier.id, patch: { ...(name.trim() !== tier.name ? { name: name.trim() } : {}), ...(orderNumber !== tier.order ? { order: orderNumber } : {}) } }) : createTier({ name: name.trim(), order: orderNumber }))}
    >
      <div className="grid gap-2">
        <Label htmlFor="tier-name">Name</Label>
        <Input id="tier-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="tier-order">Order (1 is the top)</Label>
        <Input id="tier-order" type="number" min={1} max={100} value={order} onChange={(e) => setOrder(e.target.value)} required />
      </div>
    </ActionDialog>
  );
}

function SubnetworkDialog({ tiers, controllers, subnetwork }: { tiers: TierRow[]; controllers: ControllerChoice[]; subnetwork?: SubnetworkRow }) {
  const [name, setName] = useState(subnetwork?.name ?? "");
  const [tierId, setTierId] = useState(subnetwork?.tierId ?? "");
  const [controller, setController] = useState<string[]>(subnetwork ? [subnetwork.controllerNodeId] : []);
  const controllerId = controller[0] ?? "";
  const valid = name.trim() !== "" && tierId !== "" && controllerId !== "";
  const changed = !subnetwork || name.trim() !== subnetwork.name || tierId !== subnetwork.tierId || controllerId !== subnetwork.controllerNodeId;
  return (
    <ActionDialog
      label={subnetwork ? "Edit" : "New subnetwork"}
      variant={subnetwork ? "outline" : "default"}
      icon={subnetwork ? <PencilIcon /> : <PlusIcon />}
      title={subnetwork ? `Edit ${subnetwork.name}` : "New subnetwork"}
      description={subnetwork ? "Changing the tier or controller clears its last check." : undefined}
      submitLabel="Save"
      success={subnetwork ? "Subnetwork saved" : "Subnetwork added"}
      canSubmit={valid && changed}
      onOpen={() => {
        setName(subnetwork?.name ?? "");
        setTierId(subnetwork?.tierId ?? "");
        setController(subnetwork ? [subnetwork.controllerNodeId] : []);
      }}
      onSubmit={() =>
        subnetwork
          ? updateSubnetwork({
              id: subnetwork.id,
              patch: {
                ...(name.trim() !== subnetwork.name ? { name: name.trim() } : {}),
                ...(tierId !== subnetwork.tierId ? { tierId } : {}),
                ...(controllerId !== subnetwork.controllerNodeId ? { controllerNodeId: controllerId } : {}),
              },
            })
          : createSubnetwork({ name: name.trim(), tierId, controllerNodeId: controllerId })
      }
    >
      <div className="grid gap-2">
        <Label htmlFor="sub-name">Name</Label>
        <Input id="sub-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="sub-tier">Tier</Label>
        <FieldSelect id="sub-tier" value={tierId} onChange={setTierId} options={tiers.map((t) => ({ value: t.id, label: `${t.order}. ${t.name}` }))} placeholder="Choose a tier" />
      </div>
      <div className="grid gap-2">
        <span className="text-sm font-medium">Controller</span>
        <AssetPicker assets={controllers} selected={controller} onChange={setController} />
      </div>
    </ActionDialog>
  );
}

function Check({ subnetwork }: { subnetwork: SubnetworkRow }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="outline"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const result = await validateSubnetwork(subnetwork.id);
        setBusy(false);
        if (result.error !== null) toast.error(result.error);
        else {
          const { memberCount, overlaps } = result.data;
          toast.success(`${subnetwork.name}: ${memberCount} nodes traced.${overlaps.length ? ` Shares nodes with ${overlaps.map((o) => `${o.name} (${o.sharedNodes})`).join(", ")}.` : ""}`);
        }
      }}
    >
      <CheckCheckIcon />
      {busy ? "Checking..." : "Check"}
    </Button>
  );
}
