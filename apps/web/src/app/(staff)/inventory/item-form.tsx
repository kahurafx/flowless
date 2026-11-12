"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { emptyItemForm, itemKindOptions, pricingBasisOptions, trackingOptions, type ItemForm } from "@/lib/inventory-view";
import { createItemAction, updateItemAction } from "./actions";
import type { Opt } from "./stock-dialogs";

/**
 * Create or edit an item (I-01, I-05). The code, kind, counting and unit are fixed once an item exists
 * (the database allows no change), so editing shows them read-only. A billable item names its charge item
 * and a pricing basis; only the fields the basis uses are shown.
 */
export function ItemEditor({ mode, itemId, initial, owners, currency, canManage }: { mode: "create" | "edit"; itemId?: string; initial?: ItemForm; owners: Opt[]; currency: string; canManage: boolean }) {
  const router = useRouter();
  const [form, setForm] = useState<ItemForm>(initial ?? emptyItemForm);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const edit = mode === "edit";
  const set = (patch: Partial<ItemForm>) => setForm((f) => ({ ...f, ...patch }));
  const fixed = edit;
  const disabled = !canManage || pending;

  const save = () =>
    start(async () => {
      setError(null);
      const result = edit ? await updateItemAction(itemId!, form) : await createItemAction(form);
      if (result.error !== null) return void setError(result.error);
      toast.success(edit ? "Item saved" : "Item created");
      if (!edit && result.data && "id" in result.data) router.push(`/inventory/items/${result.data.id}`);
      else router.refresh();
    });

  return (
    <form
      className="grid max-w-3xl gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      noValidate
    >
      <fieldset className="grid gap-4 sm:grid-cols-2" disabled={disabled}>
        <legend className="mb-2 font-semibold">The item</legend>
        <div className="grid gap-2">
          <Label htmlFor="item-code">Code</Label>
          <Input id="item-code" value={form.code} onChange={(e) => set({ code: e.target.value })} maxLength={40} readOnly={fixed} className="font-mono" aria-describedby="item-code-hint" />
          <span id="item-code-hint" className="text-xs text-muted-foreground">{fixed ? "Fixed once created." : "Unique. Cannot be changed later."}</span>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-name">Name</Label>
          <Input id="item-name" value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-kind">Kind</Label>
          <FieldSelect id="item-kind" value={form.kind} onChange={(v) => set({ kind: v })} options={itemKindOptions} placeholder="Choose" disabled={fixed} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-tracking">Counted</Label>
          <FieldSelect id="item-tracking" value={form.tracking} onChange={(v) => set({ tracking: v, meterModel: v === "serial" ? form.meterModel : false })} options={trackingOptions} placeholder="Choose" disabled={fixed} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-unit">Unit</Label>
          <Input id="item-unit" value={form.unit} onChange={(e) => set({ unit: e.target.value })} maxLength={20} readOnly={fixed} className="w-40" aria-describedby="item-unit-hint" />
          <span id="item-unit-hint" className="text-xs text-muted-foreground">As people say it: each, m, kg, bag, drum.</span>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-reorder">Reorder level</Label>
          <Input id="item-reorder" value={form.reorderLevel} onChange={(e) => set({ reorderLevel: e.target.value })} inputMode="decimal" className="w-40" aria-describedby="item-reorder-hint" />
          <span id="item-reorder-hint" className="text-xs text-muted-foreground">Stock in stores at or below this raises a low-stock exception. Empty for none.</span>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="item-owner">Owner</Label>
          <FieldSelect id="item-owner" value={form.ownerUserId} onChange={(v) => set({ ownerUserId: v })} options={owners} placeholder="Nobody" none="Nobody" />
          <span className="text-xs text-muted-foreground">Answers the low-stock exception.</span>
        </div>
        {form.tracking === "serial" && (
          <div className="flex items-start gap-3 sm:col-span-2">
            <Checkbox id="item-meter" className="mt-0.5" checked={form.meterModel} onCheckedChange={(v) => set({ meterModel: v === true })} />
            <div className="grid gap-0.5">
              <Label htmlFor="item-meter">This is a meter model</Label>
              <span className="text-xs text-muted-foreground">Meter models can be installed on service points.</span>
            </div>
          </div>
        )}
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2" disabled={disabled}>
        <legend className="mb-2 font-semibold">Charging the customer</legend>
        <p className="text-sm text-muted-foreground sm:col-span-2">
          A billable item used on a job for a customer account is charged through Billing, when charging is switched on in{" "}
          <a href="/settings/inventory" className="text-primary underline">Inventory settings</a>. Nothing is charged otherwise.
        </p>
        <div className="flex items-start gap-3 sm:col-span-2">
          <Checkbox id="item-billable" className="mt-0.5" checked={form.billable} onCheckedChange={(v) => set({ billable: v === true })} />
          <Label htmlFor="item-billable">This item is billable</Label>
        </div>
        {form.billable && (
          <>
            <div className="grid gap-2">
              <Label htmlFor="item-charge">Charge item code</Label>
              <Input id="item-charge" value={form.chargeItemCode} onChange={(e) => set({ chargeItemCode: e.target.value })} maxLength={40} className="font-mono" aria-describedby="item-charge-hint" />
              <span id="item-charge-hint" className="text-xs text-muted-foreground">The Tariffs charge item (material, labour or fee) it is charged under. See the Charge catalog.</span>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="item-basis">Price is</Label>
              <FieldSelect id="item-basis" value={form.pricingBasis} onChange={(v) => set({ pricingBasis: v })} options={pricingBasisOptions} placeholder="Choose how it is priced" />
            </div>
            {form.pricingBasis === "sale_price" && (
              <div className="grid gap-2">
                <Label htmlFor="item-sale">Sale price of one unit ({currency})</Label>
                <Input id="item-sale" value={form.salePrice} onChange={(e) => set({ salePrice: e.target.value })} inputMode="decimal" className="w-40" />
              </div>
            )}
            {form.pricingBasis === "cost_plus" && (
              <div className="grid gap-2">
                <Label htmlFor="item-markup">Markup on cost (%)</Label>
                <Input id="item-markup" value={form.markupPercent} onChange={(e) => set({ markupPercent: e.target.value })} inputMode="decimal" className="w-32" aria-describedby="item-markup-hint" />
                <span id="item-markup-hint" className="text-xs text-muted-foreground">12.5 adds 12.5% to what the stock was worth when used.</span>
              </div>
            )}
          </>
        )}
      </fieldset>

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {canManage ? (
        <div className="flex gap-2">
          <Button type="submit" disabled={pending}>
            {edit ? "Save changes" : "Create item"}
          </Button>
          {!edit && (
            <Button type="button" variant="ghost" onClick={() => router.push("/inventory")}>
              Cancel
            </Button>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Changing items needs the permission to manage inventory.</p>
      )}
    </form>
  );
}
