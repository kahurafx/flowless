"use client";

import { CheckIcon, CopyIcon, KeyRoundIcon, PrinterIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { claimSlipLines } from "@/lib/portal-view";
import { issueClaimAction, revokeClaimAction } from "../../actions";

interface Issued {
  code: string;
  expiresText: string;
}

/*
 * Print only the slip: everything else on the page is hidden while printing. The slip lives in the dialog's memory;
 * the code is never in a URL, a form field that is submitted, or the page's data.
 */
const PRINT_CSS = `@media print { body * { visibility: hidden !important; } #claim-slip, #claim-slip * { visibility: visible !important; } #claim-slip { position: fixed; inset: 0 auto auto 0; width: 100%; padding: 24px; color: #000; background: #fff; } }`;

/** U-01: issue a claim code for this customer. It is shown once, with a copy button and a print slip. */
export function IssueClaimDialog({ customerId, customerName, orgName, signInUrl, locale, timeZone }: { customerId: string; customerName: string; orgName: string; signInUrl: string; locale: string; timeZone: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, start] = useTransition();

  const close = () => {
    setOpen(false);
    setIssued(null); // the code is discarded with the dialog
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? (setOpen(true), setError(null), setUnreachable(false), setIssued(null)) : close())}>
      <DialogTrigger render={<Button />}>
        <KeyRoundIcon />
        Issue a claim code
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        {issued ? (
          <>
            <DialogHeader>
              <DialogTitle>Claim code for {customerName}</DialogTitle>
              <DialogDescription>Give it to the customer in person or read it out. It is shown only now; closing this window discards it.</DialogDescription>
            </DialogHeader>
            <div id="claim-slip" className="grid gap-2">
              <style>{PRINT_CSS}</style>
              {claimSlipLines({ code: issued.code, customer: customerName, orgName, signInUrl, expiresText: issued.expiresText }).map((line, i) =>
                i === 3 ? (
                  <p key={i} className="rounded-lg bg-muted p-3 text-center font-mono text-2xl tracking-widest" aria-label={`Claim code ${issued.code}`}>
                    {line}
                  </p>
                ) : (
                  <p key={i} className={i === 0 ? "font-semibold" : "text-sm"}>
                    {line}
                  </p>
                ),
              )}
            </div>
            <p role="note" className="rounded-lg bg-warning/10 p-3 text-sm">
              This is the only time the code is shown. If it is lost, issue a new one: that cancels this one.
            </p>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  navigator.clipboard
                    .writeText(issued.code)
                    .then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    })
                    .catch(() => toast.error("Couldn't copy. Select the code and copy it by hand."))
                }
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
                Copy code
              </Button>
              <Button type="button" variant="outline" onClick={() => window.print()}>
                <PrinterIcon />
                Print slip
              </Button>
              <Button type="button" onClick={close}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              start(async () => {
                const result = await issueClaimAction({ customerId, phoneUnreachable: unreachable });
                if (result.error !== null) {
                  setError(result.error);
                  return;
                }
                setError(null);
                setIssued({ code: result.data.code, expiresText: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(result.data.expiresAt)) });
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>Issue a claim code for {customerName}</DialogTitle>
              <DialogDescription>A claim code lets this customer link a phone to their accounts without a one-time code sent to the number on file. Any earlier unused code for them stops working.</DialogDescription>
            </DialogHeader>
            <div className="flex items-start gap-3">
              <Checkbox id="phone-unreachable" className="mt-0.5" checked={unreachable} onCheckedChange={(v) => setUnreachable(v === true)} />
              <div className="grid gap-0.5">
                <Label htmlFor="phone-unreachable">The phone number on file cannot be reached</Label>
                <span className="text-xs text-muted-foreground">A lost or changed SIM. Without this, a customer who has a usable phone number is refused, because they can already sign in with it.</span>
              </div>
            </div>
            {error && (
              <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="submit" disabled={pending}>
                Issue code
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function RevokeClaimButton({ claimId }: { claimId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await revokeClaimAction(claimId);
          if (result.error) toast.error(result.error);
          else {
            toast.success("Claim code revoked");
            router.refresh();
          }
        })
      }
    >
      Revoke
    </Button>
  );
}
