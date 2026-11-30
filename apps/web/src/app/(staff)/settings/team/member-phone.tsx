"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TeamMember } from "@/data/team";
import { phoneInput, phoneText } from "@/lib/staff-phone";
import { setPhoneAction } from "./actions";

/** The member's number for staff notices (K-07), added, changed or removed by someone who may. */
export function MemberPhone({ member, seesPhones }: { member: TeamMember; seesPhones: boolean }) {
  const current = member.phone ? phoneText(member.phone) : "";
  const [phone, setPhone] = useState(current);

  return (
    <fieldset className="border-b py-3">
      <legend className="label-caps pt-3 text-muted-foreground">Phone for notices</legend>
      {!seesPhones ? (
        <p className="mt-2 px-1 text-sm text-muted-foreground">Only someone who covers the whole organization can see or change staff phone numbers.</p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3 px-1 text-sm">
          <span className={current ? "tabular" : "text-muted-foreground"}>{current || "No phone number"}</span>
          <span className="flex gap-2">
            <ActionDialog
              label={current ? "Change number" : "Add number"}
              title={`${member.name}'s phone number`}
              description="Used for SMS notices to them, such as a job assigned to them when that is switched on."
              submitLabel="Save number"
              success="Phone number saved"
              canSubmit={phoneInput(phone) !== null && phone.trim() !== current}
              onOpen={() => setPhone(current)}
              onSubmit={() => setPhoneAction(member.userId, phoneInput(phone))}
            >
              <div className="grid gap-1.5">
                <Label htmlFor="member-phone">Phone number</Label>
                <Input id="member-phone" type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} autoComplete="off" />
              </div>
            </ActionDialog>
            {current && (
              <ActionDialog
                label="Remove"
                variant="ghost"
                title={`Remove ${member.name}'s phone number?`}
                description="SMS notices to them cannot be sent until a number is saved again."
                submitLabel="Remove number"
                success="Phone number removed"
                onSubmit={() => setPhoneAction(member.userId, null)}
              />
            )}
          </span>
        </div>
      )}
    </fieldset>
  );
}
