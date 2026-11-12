"use client";

import { LinkIcon, UserCheckIcon, UserXIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setIdentityStatusAction, unlinkIdentityAction } from "../../actions";

function ReasonField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>Reason (recorded in the audit log)</Label>
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} maxLength={300} />
    </div>
  );
}

export function UnlinkIdentityDialog({ identityId, customerId, phone }: { identityId: string; customerId: string; phone: string }) {
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label="Unlink"
      icon={<LinkIcon />}
      title={`Unlink ${phone} from this customer`}
      description="That phone can no longer see this customer's accounts, bills or payments. A phone match will not link it again; a claim code can."
      submitLabel="Unlink"
      success="Phone unlinked"
      variant="outline"
      canSubmit={reason.trim().length >= 3}
      onOpen={() => setReason("")}
      onSubmit={() => unlinkIdentityAction({ identityId, customerId, reason })}
    >
      <ReasonField id="unlink-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}

export function IdentityStatusDialog({ identityId, phone, disable }: { identityId: string; phone: string; disable: boolean }) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  return (
    <ActionDialog
      label={disable ? "Disable" : "Enable"}
      icon={disable ? <UserXIcon /> : <UserCheckIcon />}
      title={`${disable ? "Disable" : "Enable"} ${phone}`}
      description={
        disable
          ? "Signs this phone out everywhere and stops it signing in, for every customer it speaks for. Use it for a lost or sold phone."
          : "Lets this phone sign in again."
      }
      submitLabel={disable ? "Disable" : "Enable"}
      success={disable ? "Phone disabled" : "Phone enabled"}
      variant={disable ? "destructive" : "outline"}
      canSubmit={reason.trim().length >= 3}
      onOpen={() => setReason("")}
      onSubmit={async () => {
        const result = await setIdentityStatusAction({ identityId, status: disable ? "disabled" : "active", reason });
        if (!result.error) router.refresh();
        return { error: result.error };
      }}
    >
      <ReasonField id="status-reason" value={reason} onChange={setReason} />
    </ActionDialog>
  );
}
