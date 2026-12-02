"use client";

import { usePathname } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { readableMessage } from "@/lib/error-message";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

/** What a server action answers: an error to show, or nothing. */
export type Outcome = { error: string | null };

/**
 * A button that opens a small form in a dialog and runs one action. The dialog stays open
 * and a toast carries the message when the action is refused; it closes when it works.
 * `onOpen` runs on each opening (for example to read the device position). Whenever the
 * dialog closes, or the page changes underneath it, the form content is mounted afresh so no
 * field keeps what was typed before; `onReset` lets a caller clear the state it holds itself.
 */
export function ActionDialog({
  label,
  icon,
  variant = "outline",
  title,
  description,
  submitLabel,
  success,
  onSubmit,
  canSubmit = true,
  onOpen,
  onClose,
  onReset,
  children,
  className,
  controlled,
}: {
  label: string;
  icon?: React.ReactNode;
  variant?: "default" | "outline" | "destructive" | "secondary" | "ghost";
  title: string;
  description?: string;
  submitLabel: string;
  success: string;
  onSubmit: () => Promise<Outcome>;
  canSubmit?: boolean;
  onOpen?: () => void;
  /** Runs when the dialog closes, whether the action worked or it was dismissed (for example to refresh what a kept-open dialog held back). */
  onClose?: () => void;
  /** Runs when the dialog closes or the route changes: clear state the caller holds. */
  onReset?: () => void;
  children?: React.ReactNode;
  className?: string;
  /** Open it from elsewhere (a click on the map) instead of from its own button. */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlled ? controlled.open : ownOpen;
  const setOpen = controlled ? controlled.onOpenChange : setOwnOpen;
  const [pending, startTransition] = useTransition();
  // Bumped on each close or route change: the content below remounts, dropping its own state.
  const [generation, setGeneration] = useState(0);
  const pathname = usePathname();

  const reset = () => {
    setGeneration((g) => g + 1);
    onReset?.();
  };
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    reset();
    setOwnOpen(false);
  }

  const submit = () =>
    startTransition(async () => {
      const result = await onSubmit();
      if (result.error) {
        toast.error(readableMessage(result.error));
        return;
      }
      toast.success(success);
      setOpen(false);
      onClose?.();
      reset();
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen?.();
        else {
          onClose?.();
          reset();
        }
      }}
    >
      {!controlled && (
        <DialogTrigger render={<Button variant={variant} className={className} />}>
          {icon}
          {label}
        </DialogTrigger>
      )}
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div key={generation} className="grid gap-4">
            {children}
          </div>
          <DialogFooter>
            <Button type="submit" variant={variant === "destructive" ? "destructive" : "default"} disabled={pending || !canSubmit}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A device-event answer as an outcome: a refused or stale action carries its reason. */
export function settled(result: { error: string | null; data?: { outcome: string; reason: string | undefined } }): Outcome {
  if (result.error) return { error: result.error };
  const data = result.data;
  if (data && (data.outcome === "rejected" || data.outcome === "stale")) return { error: data.reason ?? "That wasn't possible" };
  return { error: null };
}
