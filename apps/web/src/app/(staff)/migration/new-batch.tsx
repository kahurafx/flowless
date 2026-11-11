"use client";

import { PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { tierOptions } from "@/lib/migration-view";
import { createBatchAction } from "./actions";

/** Q-04: a batch has a name and a tier. Its id is minted here and is also the id the files attach to. */
export function NewBatchDialog() {
  const router = useRouter();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [tier, setTier] = useState("A");
  return (
    <ActionDialog
      label="New batch"
      icon={<PlusIcon />}
      variant="default"
      title="New import batch"
      description="Tier A brings in opening balances and the last reading. Tier B and C also bring history. Nothing is written until you commit."
      submitLabel="Create batch"
      success="Batch created"
      canSubmit={name.trim() !== ""}
      onOpen={() => {
        setId(crypto.randomUUID());
        setName("");
        setTier("A");
      }}
      onSubmit={async () => {
        const result = await createBatchAction({ id, name, tier });
        if (result.error !== null) return { error: result.error };
        router.push(`/migration/${result.data.id}`);
        return { error: null };
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="batch-name">Name</Label>
        <Input id="batch-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="Kahawa West, cutover 1 July" required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="batch-tier">Tier</Label>
        <FieldSelect id="batch-tier" value={tier} onChange={setTier} options={tierOptions} placeholder="Choose a tier" />
      </div>
    </ActionDialog>
  );
}
