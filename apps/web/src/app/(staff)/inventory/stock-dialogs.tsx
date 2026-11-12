"use client";

import { ArrowLeftRightIcon, ArrowRightFromLineIcon, MinusCircleIcon, PackagePlusIcon, SlidersHorizontalIcon, Undo2Icon, Trash2Icon, UndoIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useMintedId } from "@/components/accounts/reason-form";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { moveStockAction, reverseMovementAction, type MoveInput } from "./actions";

export interface Opt {
  value: string;
  label: string;
}

export interface StockChoices {
  items: Opt[];
  stores: Opt[];
  holders: Opt[];
  currency: string;
}

type Kind = MoveInput["kind"];

const COPY: Record<Kind, { label: string; title: string; description: string; submit: string; success: string }> = {
  receive: { label: "Receive stock", title: "Receive stock into a store", description: "Goods arrived. The cost of one unit sets what this stock is worth; the store's average cost follows from it.", submit: "Receive", success: "Stock received" },
  adjust: { label: "Adjust", title: "Adjust a store's stock", description: "A stock-take correction in one store. A reason is required and stays in the audit log.", submit: "Record adjustment", success: "Adjustment recorded" },
  transfer: { label: "Transfer", title: "Transfer between stores", description: "Moves stock from one store to another at the value it carried.", submit: "Transfer", success: "Stock transferred" },
  writeOff: { label: "Write off", title: "Write stock off", description: "Lost, damaged or expired stock leaves the books at its value. A reason is required.", submit: "Write off", success: "Stock written off" },
  issue: { label: "Issue", title: "Issue stock to a crew or person", description: "Moves stock from a store into someone's custody. Several people may each hold part of the same stock.", submit: "Issue", success: "Stock issued" },
  return: { label: "Return", title: "Return unused stock to a store", description: "Unused stock goes from custody back to a store. It is never charged to a customer.", submit: "Return", success: "Stock returned" },
  consume: { label: "Record use", title: "Record stock used", description: "Used up from custody (or a store). Against a job, a billable item can be charged to the customer when charging is switched on.", submit: "Record use", success: "Use recorded" },
};

const ICONS: Record<Kind, React.ReactNode> = {
  receive: <PackagePlusIcon />,
  adjust: <SlidersHorizontalIcon />,
  transfer: <ArrowLeftRightIcon />,
  writeOff: <Trash2Icon />,
  issue: <ArrowRightFromLineIcon />,
  return: <UndoIcon />,
  consume: <MinusCircleIcon />,
};

/**
 * One dialog for every stock movement (I-01, I-02). It mints the movement's id each time it opens, so a
 * submit that is retried after a dropped connection is the same movement and nothing is recorded twice.
 */
export function MovementDialog({ kind, choices, variant = "outline", presetItem, holders }: { kind: Kind; choices: StockChoices; variant?: "default" | "outline"; presetItem?: string; holders?: Opt[] }) {
  const copy = COPY[kind];
  const [id, mint] = useMintedId();
  const [itemId, setItemId] = useState(presetItem ?? "");
  const [quantity, setQuantity] = useState("");
  const [storeId, setStoreId] = useState("");
  const [toStoreId, setToStoreId] = useState("");
  const [from, setFrom] = useState("");
  const [holder, setHolder] = useState("");
  const [direction, setDirection] = useState<"add" | "remove">("add");
  const [unitCost, setUnitCost] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [job, setJob] = useState("");
  const people = holders ?? choices.holders;
  const places: Opt[] = [...choices.stores.map((s) => ({ value: `store:${s.value}`, label: `${s.label} (store)` })), ...people];
  const fromOptions = kind === "consume" ? people : places;
  const needsReason = kind === "adjust" || kind === "writeOff";
  const ready =
    itemId !== "" &&
    quantity.trim() !== "" &&
    (kind === "receive" ? storeId !== "" && unitCost.trim() !== "" : true) &&
    (kind === "adjust" ? storeId !== "" : true) &&
    (kind === "transfer" ? storeId !== "" && toStoreId !== "" : true) &&
    (kind === "issue" || kind === "return" ? storeId !== "" && holder !== "" : true) &&
    (kind === "writeOff" || kind === "consume" ? from !== "" : true) &&
    (!needsReason || reason.trim().length >= 3);

  return (
    <ActionDialog
      label={copy.label}
      icon={ICONS[kind]}
      variant={variant}
      title={copy.title}
      description={copy.description}
      submitLabel={copy.submit}
      success={copy.success}
      canSubmit={ready}
      onOpen={() => {
        mint();
        setItemId(presetItem ?? "");
        setQuantity("");
        setStoreId("");
        setToStoreId("");
        setFrom("");
        setHolder("");
        setDirection("add");
        setUnitCost("");
        setReason("");
        setNote("");
        setJob("");
      }}
      onSubmit={async () =>
        moveStockAction({
          kind,
          id,
          itemId,
          quantity,
          ...(kind === "transfer" ? { fromStoreId: storeId, toStoreId } : { storeId }),
          from,
          holder,
          direction,
          unitCost,
          reason,
          note,
          workOrderId: job,
        })
      }
    >
      <div className="grid gap-2">
        <Label htmlFor={`mv-${kind}-item`}>Item</Label>
        <FieldSelect id={`mv-${kind}-item`} value={itemId} onChange={setItemId} options={choices.items} placeholder="Choose an item" disabled={presetItem !== undefined} />
      </div>

      {(kind === "receive" || kind === "adjust" || kind === "issue" || kind === "transfer") && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-store`}>{kind === "transfer" ? "From store" : kind === "issue" ? "From store" : "Store"}</Label>
          <FieldSelect id={`mv-${kind}-store`} value={storeId} onChange={setStoreId} options={choices.stores} placeholder="Choose a store" />
        </div>
      )}
      {kind === "transfer" && (
        <div className="grid gap-2">
          <Label htmlFor="mv-transfer-to">To store</Label>
          <FieldSelect id="mv-transfer-to" value={toStoreId} onChange={setToStoreId} options={choices.stores.filter((s) => s.value !== storeId)} placeholder="Choose a store" />
        </div>
      )}
      {(kind === "issue" || kind === "return") && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-holder`}>{kind === "issue" ? "Issue to" : "Returned by"}</Label>
          <FieldSelect id={`mv-${kind}-holder`} value={holder} onChange={setHolder} options={people} placeholder="Choose a person or crew" />
        </div>
      )}
      {kind === "return" && (
        <div className="grid gap-2">
          <Label htmlFor="mv-return-store">Back to store</Label>
          <FieldSelect id="mv-return-store" value={storeId} onChange={setStoreId} options={choices.stores} placeholder="Choose a store" />
        </div>
      )}
      {(kind === "writeOff" || kind === "consume") && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-from`}>{kind === "consume" ? "Whose stock" : "Written off from"}</Label>
          <FieldSelect id={`mv-${kind}-from`} value={from} onChange={setFrom} options={fromOptions} placeholder={kind === "consume" ? "Choose a person or crew" : "Choose a store or holder"} />
        </div>
      )}
      {kind === "adjust" && (
        <div className="grid gap-2">
          <Label htmlFor="mv-adjust-direction">Correction</Label>
          <FieldSelect
            id="mv-adjust-direction"
            value={direction}
            onChange={(v) => setDirection(v === "remove" ? "remove" : "add")}
            options={[
              { value: "add", label: "Add stock found" },
              { value: "remove", label: "Remove stock missing" },
            ]}
            placeholder="Choose"
          />
        </div>
      )}

      <div className="grid gap-2">
        <Label htmlFor={`mv-${kind}-qty`}>Quantity</Label>
        <Input id={`mv-${kind}-qty`} value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="decimal" className="w-40" aria-describedby={`mv-${kind}-qty-hint`} />
        <span id={`mv-${kind}-qty-hint`} className="text-xs text-muted-foreground">Up to three decimals, like 2.5.</span>
      </div>
      {(kind === "receive" || (kind === "adjust" && direction === "add")) && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-cost`}>
            Cost of one unit ({choices.currency}){kind === "adjust" ? ", optional" : ""}
          </Label>
          <Input id={`mv-${kind}-cost`} value={unitCost} onChange={(e) => setUnitCost(e.target.value)} inputMode="decimal" className="w-40" aria-describedby={`mv-${kind}-cost-hint`} />
          <span id={`mv-${kind}-cost-hint`} className="text-xs text-muted-foreground">{kind === "adjust" ? "Left empty, the store's average cost is used." : "Money, like 150.00. Zero is allowed for free stock."}</span>
        </div>
      )}
      {needsReason && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-reason`}>Reason</Label>
          <Textarea id={`mv-${kind}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={300} required />
        </div>
      )}
      {(kind === "issue" || kind === "return" || kind === "consume") && (
        <div className="grid gap-2">
          <Label htmlFor={`mv-${kind}-job`}>Job (optional)</Label>
          <Input id={`mv-${kind}-job`} value={job} onChange={(e) => setJob(e.target.value)} className="font-mono text-xs" placeholder="The job's id" aria-describedby={`mv-${kind}-job-hint`} />
          <span id={`mv-${kind}-job-hint`} className="text-xs text-muted-foreground">Copy the id from the job page. Material used on a job can be charged to the customer.</span>
        </div>
      )}
      <div className="grid gap-2">
        <Label htmlFor={`mv-${kind}-note`}>Note (optional)</Label>
        <Input id={`mv-${kind}-note`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
      </div>
    </ActionDialog>
  );
}

/** I-01: undoes one movement. It is recorded as a new reversal movement; the original stays in the log, and a reversal cannot be reversed. */
export function ReverseDialog({ movementId, summary }: { movementId: string; summary: string }) {
  const [id, mint] = useMintedId();
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Reverse"
      icon={<Undo2Icon />}
      variant="ghost"
      title="Reverse this movement"
      description={`${summary}. The original stays in the log and a reversal moves the stock back. It is refused if the stock has since been used elsewhere.`}
      submitLabel="Reverse"
      success="Movement reversed"
      canSubmit={reason.trim().length >= 3}
      onOpen={() => {
        mint();
        setReason("");
      }}
      onSubmit={() => reverseMovementAction({ id, movementId, reason })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`reverse-reason-${movementId}`}>Reason</Label>
        <Textarea id={`reverse-reason-${movementId}`} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={300} required />
      </div>
    </ActionDialog>
  );
}
