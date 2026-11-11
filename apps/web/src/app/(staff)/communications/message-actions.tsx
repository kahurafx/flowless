"use client";

import { RotateCcwIcon, SendIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resendMessageAction, retryMessageAction } from "./actions";

/** N-01, N-03: another attempt at a failed message. It is the same message, so nothing is sent twice. */
export function RetryMessageButton({ messageId }: { messageId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await retryMessageAction(messageId);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Queued to send again");
            router.refresh();
          }
        })
      }
    >
      <RotateCcwIcon />
      Retry
    </Button>
  );
}

/** N-01: a bill message again, at the customer's request. Optional new number. */
export function ResendDialog({ messageId }: { messageId: string }) {
  const [phone, setPhone] = useState("");
  return (
    <ActionDialog
      label="Resend bill message"
      icon={<SendIcon />}
      title="Resend this bill message"
      description="Sends the bill message again as a new message, within the limit set in Communications settings. Leave the number empty to use the same one."
      submitLabel="Resend"
      success="Message queued"
      onOpen={() => setPhone("")}
      onSubmit={() => resendMessageAction({ messageId, phone })}
    >
      <div className="grid gap-2">
        <Label htmlFor="resend-phone">Phone number (optional)</Label>
        <Input id="resend-phone" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" className="max-w-xs" />
      </div>
    </ActionDialog>
  );
}
