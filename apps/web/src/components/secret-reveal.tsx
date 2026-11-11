"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export interface Revealed {
  title: string;
  description: string;
  values: { label: string; value: string }[];
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid gap-1">
      <p className="label-caps text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-muted p-2 text-xs">{value}</code>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={`Copy ${label}`}
          onClick={() =>
            navigator.clipboard
              .writeText(value)
              .then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              })
              .catch(() => toast.error("Couldn't copy. Select the text and copy it by hand."))
          }
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
    </div>
  );
}

/**
 * Shows a secret once (an API token, a signing secret, a callback URL) with a copy button. It
 * lives only in the page's memory: closing the dialog discards it and nothing stores it.
 */
export function SecretReveal({ revealed, onClose }: { revealed: Revealed | null; onClose: () => void }) {
  return (
    <Dialog open={revealed !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{revealed?.title}</DialogTitle>
          <DialogDescription>{revealed?.description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">{revealed?.values.map((v) => <CopyRow key={v.label} label={v.label} value={v.value} />)}</div>
        <p role="note" className="rounded-lg bg-warning/10 p-3 text-sm">
          This is the only time it is shown. If you lose it, make a new one.
        </p>
        <DialogFooter>
          <Button onClick={onClose}>I have copied it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
