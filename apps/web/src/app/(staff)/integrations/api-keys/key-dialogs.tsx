"use client";

import { BanIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { SecretReveal, type Revealed } from "@/components/secret-reveal";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createApiKeyAction, revokeApiKeyAction } from "../actions";

/** K-11: create a key. Only permissions the creator holds can be given; the token is shown once. */
export function CreateKeyDialog({ permissions, labels }: { permissions: string[]; labels: Record<string, string> }) {
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [expiry, setExpiry] = useState("");
  const [rate, setRate] = useState("60");
  const [shown, setShown] = useState<Revealed | null>(null);
  const toggle = (p: string) => setChosen((c) => (c.includes(p) ? c.filter((x) => x !== p) : [...c, p]));
  return (
    <>
      <ActionDialog
        label="Create a key"
        icon={<PlusIcon />}
        variant="default"
        title="Create an API key"
        description="A key can read the data its permissions allow through /api/v1, and nothing else. It can never manage access, settings or integrations."
        submitLabel="Create key"
        success="Key created"
        canSubmit={name.trim() !== "" && chosen.length > 0}
        onOpen={() => {
          setName("");
          setChosen([]);
          setExpiry("");
          setRate("60");
        }}
        onSubmit={async () => {
          const result = await createApiKeyAction({ name, permissions: chosen, expiry, rateLimit: rate });
          if (result.error === null) setShown({ title: "Your new API key", description: `Send it as a bearer token. Its prefix is ${result.data.prefix}.`, values: [{ label: "Token", value: result.data.token }] });
          return { error: result.error };
        }}
      >
        <div className="grid gap-2">
          <Label htmlFor="key-name">Name</Label>
          <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
        </div>
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">Permissions</legend>
          <div className="grid max-h-48 gap-2 overflow-y-auto rounded-lg border p-3">
            {permissions.map((p) => (
              <div key={p} className="flex items-center gap-3">
                <Checkbox id={`kp-${p}`} checked={chosen.includes(p)} onCheckedChange={() => toggle(p)} />
                <Label htmlFor={`kp-${p}`} className="font-normal">
                  {labels[p] ?? p}
                </Label>
              </div>
            ))}
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-2">
            <Label htmlFor="key-expiry">Expires (optional)</Label>
            <Input id="key-expiry" type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="key-rate">Requests a minute</Label>
            <Input id="key-rate" value={rate} onChange={(e) => setRate(e.target.value)} inputMode="numeric" />
          </div>
        </div>
      </ActionDialog>
      <SecretReveal revealed={shown} onClose={() => setShown(null)} />
    </>
  );
}

/** Revoking takes effect on the key's next request. */
export function RevokeKeyDialog({ id, name }: { id: string; name: string }) {
  return (
    <ActionDialog
      label="Revoke"
      icon={<BanIcon />}
      variant="outline"
      title={`Revoke ${name}`}
      description="The key stops working at once, on its next request. This cannot be undone; make a new key if it is needed again."
      submitLabel="Revoke key"
      success="Key revoked"
      onSubmit={() => revokeApiKeyAction(id)}
    />
  );
}
