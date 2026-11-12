"use client";

import { PlusIcon, RefreshCwIcon, RotateCcwIcon, PencilIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { checkLowStockAction, createStoreAction, retryChargeAction, setItemActiveAction, updateStoreAction } from "./actions";

/** I-01: new store. */
export function NewStoreDialog() {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  return (
    <ActionDialog
      label="New store"
      icon={<PlusIcon />}
      variant="default"
      title="New store"
      description="A place that holds stock. The code is unique and cannot be changed later."
      submitLabel="Create store"
      success="Store created"
      canSubmit={code.trim() !== "" && name.trim() !== ""}
      onOpen={() => {
        setCode("");
        setName("");
      }}
      onSubmit={() => createStoreAction({ code, name })}
    >
      <div className="grid gap-2">
        <Label htmlFor="store-code">Code</Label>
        <Input id="store-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={30} className="w-48 font-mono" />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="store-name">Name</Label>
        <Input id="store-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
      </div>
    </ActionDialog>
  );
}

/** Rename a store or take it out of use. A store holding stock stays in the books either way. */
export function EditStoreDialog({ id, code, name: initial, active: initialActive }: { id: string; code: string; name: string; active: boolean }) {
  const [name, setName] = useState(initial);
  const [active, setActive] = useState(initialActive);
  return (
    <ActionDialog
      label="Edit"
      icon={<PencilIcon />}
      variant="ghost"
      title={`Edit store ${code}`}
      description="An inactive store takes no new stock but keeps what it holds."
      submitLabel="Save"
      success="Store saved"
      canSubmit={name.trim() !== ""}
      onOpen={() => {
        setName(initial);
        setActive(initialActive);
      }}
      onSubmit={() => updateStoreAction({ id, name, active })}
    >
      <div className="grid gap-2">
        <Label htmlFor={`store-name-${id}`}>Name</Label>
        <Input id={`store-name-${id}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
      </div>
      <div className="flex items-center gap-3">
        <Checkbox id={`store-active-${id}`} checked={active} onCheckedChange={(v) => setActive(v === true)} />
        <Label htmlFor={`store-active-${id}`}>In use</Label>
      </div>
    </ActionDialog>
  );
}

/** Takes an item out of use or back. */
export function ItemActiveButton({ id, active }: { id: string; active: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await setItemActiveAction(id, !active);
          if (result.error) toast.error(result.error);
          else {
            toast.success(active ? "Item taken out of use" : "Item back in use");
            router.refresh();
          }
        })
      }
    >
      {active ? "Take out of use" : "Put back in use"}
    </Button>
  );
}

/** Runs the reorder-level check now (the worker also does it every minute). */
export function LowStockCheckButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await checkLowStockAction();
          if (result.error !== null) return void toast.error(result.error);
          toast.success(result.data.raised + result.data.resolved === 0 ? "Checked: nothing changed" : `Checked: ${result.data.raised} raised, ${result.data.resolved} resolved`);
          router.refresh();
        })
      }
    >
      <RefreshCwIcon />
      Check reorder levels
    </Button>
  );
}

/** I-05: another look at a charge that was skipped or failed, after the price, the job or the licence is fixed. */
export function RetryChargeButton({ movementId, label }: { movementId: string; label: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      aria-label={`Retry the charge for ${label}`}
      onClick={() =>
        start(async () => {
          const result = await retryChargeAction(movementId);
          if (result.error !== null) return void toast.error(result.error);
          toast.success(`Charge is now: ${result.data.status}`);
          router.refresh();
        })
      }
    >
      <RotateCcwIcon />
      Retry
    </Button>
  );
}
