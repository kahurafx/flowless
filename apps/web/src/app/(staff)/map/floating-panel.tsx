"use client";

import { ChevronDownIcon, XIcon } from "lucide-react";
import { useId, type KeyboardEventHandler, type ReactNode, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A collapsible card floating over the map. From `lg` it sits in its column (the parent decides which);
 * below that a closed card is an icon chip and an open one is a bottom sheet above the toolbar, so cards
 * never cover the map's top controls on a phone. Collapsing is instant (no motion to reduce); opening
 * fades in only where motion is allowed.
 */
export function FloatingPanel({
  title,
  icon,
  open,
  onOpenChange,
  onClose,
  children,
  bodyClassName,
  panelRef,
  onKeyDown,
}: {
  title: string;
  icon: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Adds a close button (for a card that is shown only while it has something to show). */
  onClose?: () => void;
  children: ReactNode;
  bodyClassName?: string;
  panelRef?: Ref<HTMLElement>;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
}) {
  const bodyId = useId();
  return (
    <section
      ref={panelRef}
      aria-label={title}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={cn(
        "floating-card pointer-events-auto flex min-h-0 shrink flex-col overflow-hidden rounded-xl outline-none lg:w-64 xl:w-72",
        open && "max-lg:absolute max-lg:inset-x-4 max-lg:bottom-24 max-lg:z-20 max-lg:max-h-[55dvh] motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150",
      )}
    >
      <div className="flex items-center">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          aria-label={title}
          onClick={() => onOpenChange(!open)}
          className="flex min-h-11 flex-1 items-center gap-2 rounded-xl px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="text-muted-foreground [&_svg]:size-4" aria-hidden>
            {icon}
          </span>
          <span className={cn("flex-1 text-left", !open && "max-lg:sr-only")}>{title}</span>
          <ChevronDownIcon className={cn("size-4 text-muted-foreground", open && "rotate-180", !open && "max-lg:hidden")} aria-hidden />
        </button>
        {onClose && open && (
          <Button variant="ghost" size="icon" onClick={onClose} aria-label={`Close ${title.toLowerCase()}`} className="mr-1">
            <XIcon />
          </Button>
        )}
      </div>
      {open && (
        <div id={bodyId} className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-3", bodyClassName ?? "lg:max-h-[min(38dvh,24rem)]")}>
          {children}
        </div>
      )}
    </section>
  );
}
