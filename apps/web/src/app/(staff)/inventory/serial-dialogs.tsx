"use client";

import { ArrowRightFromLineIcon, ArrowLeftRightIcon, PlugZapIcon, PlusIcon, PowerOffIcon, UnplugIcon, UndoIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useMintedId } from "@/components/accounts/reason-form";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { parseSerialList } from "@/lib/inventory-view";
import { servicePointsOfAccountAction } from "../metering/actions";
import { moveSerialAction, registerSerialsAction, type SerialMove } from "./actions";
import type { Opt } from "./stock-dialogs";

/** I-01: puts new meters on the register in a store. The serial numbers are typed one per line; each gets an id minted when the dialog opens, so a retry registers nothing twice. */
export function RegisterSerialsDialog({ items, stores, currency }: { items: Opt[]; stores: Opt[]; currency: string }) {
  const [ids, setIds] = useState<string[]>([]);
  const [itemId, setItemId] = useState("");
  const [storeId, setStoreId] = useState("");
  const [text, setText] = useState("");
  const [cost, setCost] = useState("");
  const parsed = parseSerialList(text);
  // Ids grow with the list and are never reused for another position within one opening.
  const idsFor = (n: number) => {
    if (ids.length >= n) return ids;
    const more = [...ids, ...Array.from({ length: n - ids.length }, () => crypto.randomUUID())];
    setIds(more);
    return more;
  };
  return (
    <ActionDialog
      label="Register meters"
      icon={<PlusIcon />}
      variant="default"
      title="Register meters in a store"
      description="Each meter has its own serial number and starts in the store you choose."
      submitLabel={`Register ${parsed.serials.length || ""} meter${parsed.serials.length === 1 ? "" : "s"}`.replace("  ", " ")}
      success="Meters registered"
      canSubmit={itemId !== "" && storeId !== "" && parsed.serials.length > 0 && !parsed.tooMany}
      onOpen={() => {
        setIds([]);
        setItemId("");
        setStoreId("");
        setText("");
        setCost("");
      }}
      onSubmit={() => registerSerialsAction({ itemId, storeId, serialsText: text, unitCost: cost, ids: idsFor(parsed.serials.length) })}
    >
      <div className="grid gap-2">
        <Label htmlFor="reg-item">Meter model</Label>
        <FieldSelect id="reg-item" value={itemId} onChange={setItemId} options={items} placeholder="Choose a serial-tracked item" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="reg-store">Store</Label>
        <FieldSelect id="reg-store" value={storeId} onChange={setStoreId} options={stores} placeholder="Choose a store" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="reg-serials">Serial numbers</Label>
        <Textarea id="reg-serials" value={text} onChange={(e) => setText(e.target.value)} rows={5} className="font-mono text-xs" aria-describedby="reg-serials-hint" />
        <span id="reg-serials-hint" className="text-xs text-muted-foreground">
          One per line, or separated by commas. {parsed.serials.length} typed{parsed.duplicates.length > 0 ? `, ${parsed.duplicates.length} typed twice` : ""}{parsed.tooMany ? ", too many (at most 200)" : ""}.
        </span>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="reg-cost">Cost of one meter ({currency}), optional</Label>
        <Input id="reg-cost" value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" className="w-40" />
      </div>
    </ActionDialog>
  );
}

const ICON = { transfer: <ArrowLeftRightIcon />, issue: <ArrowRightFromLineIcon />, return: <UndoIcon />, install: <PlugZapIcon />, remove: <UnplugIcon />, retire: <PowerOffIcon /> } as const;

/** The actions that make sense for a status, as wayfinding; the procedures decide. */
export function serialActions(status: string | null): SerialMove["kind"][] {
  switch (status) {
    case "in_store":
      return ["issue", "transfer", "install", "retire"];
    case "issued":
      return ["return", "install", "retire"];
    case "installed":
      return ["remove"];
    case "removed":
      return ["return", "retire"];
    default:
      return [];
  }
}

/**
 * One meter's actions (I-02, I-03): custody only. Metering's own register is separate and the nightly
 * consistency check compares the two. Install finds the service point through its account; remove is
 * prefilled with the service point the meter came from.
 */
export function SerialActions({ serial, status, canIssue, canManage, stores, holders, installedAt }: { serial: string; status: string | null; canIssue: boolean; canManage: boolean; stores: Opt[]; holders: Opt[]; installedAt: string | null }) {
  const kinds = serialActions(status).filter((k) => (k === "transfer" || k === "retire" ? canManage : canIssue));
  return (
    <div className="flex flex-wrap gap-2">
      {kinds.map((kind) => (
        <SerialActionDialog key={kind} kind={kind} serial={serial} stores={stores} holders={holders} installedAt={installedAt} />
      ))}
    </div>
  );
}

const COPY: Record<SerialMove["kind"], { label: string; title: string; description: string }> = {
  transfer: { label: "Move to another store", title: "Move this meter to another store", description: "Custody only; the meter stays in a store." },
  issue: { label: "Issue", title: "Issue this meter to a person or crew", description: "The meter goes into their custody." },
  return: { label: "Return to a store", title: "Return this meter to a store", description: "Puts the meter back in a store from custody." },
  install: { label: "Install", title: "Install this meter on a service point", description: "Records custody only. Metering's own install, with the first reading, is on the meter's page under Metering; the nightly check compares them." },
  remove: { label: "Remove", title: "Remove this meter from its service point", description: "The meter comes off into a store or a person's hands. Retire it afterwards when it is faulty." },
  retire: { label: "Retire", title: "Retire this meter", description: "A retired meter leaves the books and cannot be used again. A reason is required." },
};

function SerialActionDialog({ kind, serial, stores, holders, installedAt }: { kind: SerialMove["kind"]; serial: string; stores: Opt[]; holders: Opt[]; installedAt: string | null }) {
  const copy = COPY[kind];
  const [id, mint] = useMintedId();
  const [storeId, setStoreId] = useState("");
  const [holder, setHolder] = useState("");
  const [reason, setReason] = useState("");
  const [number, setNumber] = useState("");
  const [points, setPoints] = useState<{ id: string; address: string; status: string }[] | null>(null);
  const [lookup, setLookup] = useState<string | null>(null);
  const [pointId, setPointId] = useState(installedAt ?? "");
  const [to, setTo] = useState("");
  const places: Opt[] = [...stores.map((s) => ({ value: `store:${s.value}`, label: `${s.label} (store)` })), ...holders];
  const find = async () => {
    const result = await servicePointsOfAccountAction(number);
    if (result.error !== null) {
      setPoints(null);
      setLookup(result.error);
    } else {
      setLookup(`${result.data.accountName}: ${result.data.points.length} service point${result.data.points.length === 1 ? "" : "s"}`);
      setPoints(result.data.points);
      setPointId(result.data.points.length === 1 ? result.data.points[0]!.id : "");
    }
  };
  const ready =
    kind === "transfer" || kind === "return" ? storeId !== "" : kind === "issue" ? holder !== "" : kind === "retire" ? reason.trim().length >= 3 : kind === "install" ? pointId !== "" : pointId !== "" && to !== "";
  return (
    <ActionDialog
      label={copy.label}
      icon={ICON[kind]}
      variant={kind === "retire" ? "ghost" : "outline"}
      title={copy.title}
      description={`${serial}. ${copy.description}`}
      submitLabel={copy.label}
      success="Done"
      canSubmit={ready}
      onOpen={() => {
        mint();
        setStoreId("");
        setHolder("");
        setReason("");
        setNumber("");
        setPoints(null);
        setLookup(null);
        setPointId(installedAt ?? "");
        setTo("");
      }}
      onSubmit={() => moveSerialAction({ kind, id, serial, storeId, holder, reason, servicePointId: pointId, to })}
    >
      {(kind === "transfer" || kind === "return") && (
        <div className="grid gap-2">
          <Label htmlFor={`ser-${kind}-store`}>Store</Label>
          <FieldSelect id={`ser-${kind}-store`} value={storeId} onChange={setStoreId} options={stores} placeholder="Choose a store" />
        </div>
      )}
      {kind === "issue" && (
        <div className="grid gap-2">
          <Label htmlFor="ser-issue-holder">Issue to</Label>
          <FieldSelect id="ser-issue-holder" value={holder} onChange={setHolder} options={holders} placeholder="Choose a person or crew" />
        </div>
      )}
      {kind === "retire" && (
        <div className="grid gap-2">
          <Label htmlFor="ser-retire-reason">Reason</Label>
          <Textarea id="ser-retire-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={300} required />
        </div>
      )}
      {kind === "install" && (
        <div className="grid gap-2">
          <Label htmlFor="ser-install-account">Account number</Label>
          <div className="flex gap-2">
            <Input id="ser-install-account" value={number} onChange={(e) => setNumber(e.target.value)} className="max-w-48" />
            <Button type="button" variant="outline" onClick={find} disabled={!number.trim()}>
              Find
            </Button>
          </div>
          {lookup && <p role="status" className="text-xs text-muted-foreground">{lookup}</p>}
          {points && points.length > 0 && (
            <>
              <Label htmlFor="ser-install-point">Service point</Label>
              <FieldSelect id="ser-install-point" value={pointId} onChange={setPointId} options={points.map((p) => ({ value: p.id, label: `${p.address} (${p.status})` }))} placeholder="Choose a service point" />
            </>
          )}
          <p className="text-xs text-muted-foreground">Looking up an account needs Accounts and the permission to read it.</p>
        </div>
      )}
      {kind === "remove" && (
        <>
          <div className="grid gap-2">
            <Label htmlFor="ser-remove-point">Service point it came off</Label>
            <Input id="ser-remove-point" value={pointId} onChange={(e) => setPointId(e.target.value.trim())} className="font-mono text-xs" readOnly={installedAt !== null} aria-describedby="ser-remove-point-hint" />
            <span id="ser-remove-point-hint" className="text-xs text-muted-foreground">{installedAt ? "Taken from the install record." : "The id of the service point from the install record."}</span>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="ser-remove-to">Goes to</Label>
            <FieldSelect id="ser-remove-to" value={to} onChange={setTo} options={places} placeholder="Choose a store or person" />
          </div>
        </>
      )}
    </ActionDialog>
  );
}
