"use client";

import { CircleDotIcon, MousePointer2Icon, MoveIcon, PenLineIcon, Spline } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Tool } from "./map-config";
import type { ToolState } from "./map-view";

const TOOLS: { tool: Tool; label: string; icon: ReactNode }[] = [
  { tool: "select", label: "Select", icon: <MousePointer2Icon /> },
  { tool: "add-node", label: "Add node", icon: <CircleDotIcon /> },
  { tool: "draw-pipe", label: "Draw pipe", icon: <Spline /> },
  { tool: "move-node", label: "Move node", icon: <MoveIcon /> },
  { tool: "draw-dma", label: "Draw DMA", icon: <PenLineIcon /> },
];

/**
 * The bottom-centre tool bar. A tool that is off stays visible with its reason: it is `aria-disabled`
 * (so it keeps focus and its tooltip), the reason is read out as its description, and activating it does nothing.
 */
export function MapToolbar({ active, states, onChoose }: { active: Tool; states: Record<Tool, ToolState>; onChoose: (tool: Tool) => void }) {
  return (
    <div role="toolbar" aria-label="Map tools" className="floating-card pointer-events-auto flex items-center gap-0.5 rounded-xl p-1">
      {TOOLS.map(({ tool, label, icon }) => {
        const state = states[tool];
        const pressed = active === tool;
        return (
          <Tooltip key={tool}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={pressed}
                  aria-disabled={!state.enabled || undefined}
                  aria-describedby={state.reason ? `tool-why-${tool}` : undefined}
                  onClick={() => state.enabled && onChoose(pressed && tool !== "select" ? "select" : tool)}
                  className={cn(
                    "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg px-2.5 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4",
                    pressed ? "bg-primary text-primary-foreground" : "hover:bg-accent",
                    !state.enabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
                  )}
                />
              }
            >
              {icon}
              <span className="max-xl:sr-only">{label}</span>
              {state.reason && (
                <span id={`tool-why-${tool}`} className="sr-only">
                  {state.reason}
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent>{state.reason ? `${label}: ${state.reason}` : label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
