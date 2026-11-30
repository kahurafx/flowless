"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { phoneInput, phoneText } from "@/lib/staff-phone";
import { setMyPhoneAction } from "./actions";

/** The member's own number (K-07): saved as typed, shown back as the API stored it. */
export function PhoneForm({ phone }: { phone: string | null }) {
  const current = phone ? phoneText(phone) : "";
  const [typed, setTyped] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const save = (value: string | null) =>
    startTransition(async () => {
      setError(null);
      const result = await setMyPhoneAction(value);
      if (result.error !== null) return setError(result.error);
      // What was typed may be stored in another form ("0700..." as "+254700..."): show that.
      setTyped(result.data.phone ? phoneText(result.data.phone) : "");
      toast.success(result.data.phone ? "Phone number saved" : "Phone number removed");
    });

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        save(phoneInput(typed));
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="my-phone">Phone number</Label>
        <Input
          id="my-phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          className="max-w-xs"
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            setError(null);
          }}
          maxLength={30}
          aria-invalid={error !== null}
          aria-describedby="my-phone-hint"
        />
        <p id="my-phone-hint" className="max-w-prose text-xs text-muted-foreground">
          Used for SMS notices to you, such as a job assigned to you when your organization has switched that on. Only you and the people who manage staff access can see it.
        </p>
      </div>
      {error && (
        <p role="alert" className="max-w-prose rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || phoneInput(typed) === null || typed.trim() === current}>
          {pending ? "Saving…" : "Save number"}
        </Button>
        {current && (
          <Button type="button" variant="ghost" disabled={pending} onClick={() => save(null)}>
            Remove number
          </Button>
        )}
      </div>
    </form>
  );
}
