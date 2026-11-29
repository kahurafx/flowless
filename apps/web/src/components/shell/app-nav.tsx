"use client";

import Link from "next/link";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  groupedNav,
  groupForPath,
  currentHref,
  type GroupedNavGroup,
  type NavGroupId,
  type NavItem,
} from "./nav";

/** Where the second level is, derived from the route: only a drill-down group has a panel. */
function panelFor(
  groups: readonly GroupedNavGroup[],
  flat: boolean,
  active: NavGroupId | null,
) {
  const group = flat
    ? undefined
    : groups.find((g) => g.id === active && g.kind === "drill");
  return { id: group?.id ?? null, open: group !== undefined };
}

function ItemLink({
  item,
  current,
  onNavigate,
  tooltip,
}: {
  item: NavItem;
  current: string | null;
  onNavigate: () => void;
  tooltip?: string;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={item.href === current}
        tooltip={tooltip}
        onClick={onNavigate}
        aria-current={item.href === current ? "page" : undefined}
        render={<Link href={item.href} />}
      >
        <item.icon />
        <span className="truncate">{item.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** A group's items, under their sub-headings when it has any (Settings). */
function GroupItems({
  group,
  current,
  onNavigate,
}: {
  group: GroupedNavGroup;
  current: string | null;
  onNavigate: () => void;
}) {
  const base = useId();
  if (group.sections.length === 0) {
    return (
      <SidebarMenu>
        {group.items.map((item) => (
          <ItemLink
            key={item.href}
            item={item}
            current={current}
            onNavigate={onNavigate}
          />
        ))}
      </SidebarMenu>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {group.sections.map((section) => (
        <section key={section.id} aria-labelledby={`${base}-${section.id}`}>
          <h3
            id={`${base}-${section.id}`}
            className="label-caps px-2 pb-1 text-muted-foreground"
          >
            {section.label}
          </h3>
          <SidebarMenu>
            {section.items.map((item) => (
              <ItemLink
                key={item.href}
                item={item}
                current={current}
                onNavigate={onNavigate}
              />
            ))}
          </SidebarMenu>
        </section>
      ))}
    </div>
  );
}

/**
 * The sidebar's navigation: a group list that drills into a second level (K-03, K-04, NF-32, NF-42).
 * Few items: a flat list. One-item groups: direct links. Collapsed to icons: a rail with flyouts.
 */
export function AppNav({
  items,
  pathname,
}: {
  items: readonly NavItem[];
  pathname: string;
}) {
  const { state, isMobile, setOpenMobile } = useSidebar();
  const { flat, groups } = groupedNav(items);
  const current = currentHref(pathname, items);
  const active = groupForPath(pathname, items);

  // The panel for the route opens on load and on every navigation (deep links land inside it).
  const [seen, setSeen] = useState(pathname);
  const [panel, setPanel] = useState(() => panelFor(groups, flat, active));
  if (seen !== pathname) {
    setSeen(pathname);
    setPanel(panelFor(groups, flat, active));
  }
  const [flyout, setFlyout] = useState<NavGroupId | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const levelOne = useRef<HTMLDivElement>(null);
  const levelTwo = useRef<HTMLDivElement>(null);
  const moveFocus = useRef<"first" | "origin" | null>(null);
  const panelId = useId();

  // Focus follows the user's own level change, never a route-derived one.
  useEffect(() => {
    const target = moveFocus.current;
    moveFocus.current = null;
    if (target === "first")
      levelTwo.current
        ?.querySelector<HTMLElement>("a[href]")
        ?.focus({ preventScroll: true });
    if (target === "origin" && panel.id)
      levelOne.current
        ?.querySelector<HTMLElement>(`[data-group="${panel.id}"]`)
        ?.focus({ preventScroll: true });
  }, [panel]);

  const onNavigate = () => {
    setFlyout(null);
    if (isMobile) setOpenMobile(false);
  };
  const drillGroup = groups.find((g) => g.id === panel.id);
  const enter = (group: GroupedNavGroup) => {
    moveFocus.current = "first";
    setPanel({ id: group.id, open: true });
    setAnnouncement(`${group.label}, ${group.items.length} pages`);
  };
  const back = () => {
    moveFocus.current = "origin";
    setPanel((p) => ({ ...p, open: false }));
    setAnnouncement("Main menu");
  };

  const collapsed = state === "collapsed" && !isMobile;

  if (flat || collapsed) {
    return (
      <nav aria-label="Main">
        <SidebarMenu>
          {groups.map((group) =>
            group.kind === "direct" ? (
              group.items.map((item) => (
                <ItemLink
                  key={item.href}
                  item={item}
                  current={current}
                  onNavigate={onNavigate}
                  tooltip={item.label}
                />
              ))
            ) : (
              <SidebarMenuItem key={group.id}>
                <Popover
                  open={flyout === group.id}
                  onOpenChange={(open) => setFlyout(open ? group.id : null)}
                >
                  <SidebarMenuButton
                    isActive={group.id === active}
                    tooltip={group.label}
                    render={<PopoverTrigger />}
                    aria-label={`${group.label}, ${group.items.length} pages`}
                  >
                    <group.icon />
                  </SidebarMenuButton>
                  <PopoverContent
                    side="right"
                    align="start"
                    sideOffset={8}
                    aria-label={group.label}
                  >
                    <p className="px-2 py-1.5 text-sm font-semibold">
                      {group.label}
                    </p>
                    <GroupItems
                      group={group}
                      current={current}
                      onNavigate={onNavigate}
                    />
                  </PopoverContent>
                </Popover>
              </SidebarMenuItem>
            ),
          )}
        </SidebarMenu>
      </nav>
    );
  }

  return (
    <nav aria-label="Main" className="min-h-0 flex-1 overflow-hidden">
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div
        className={`flex h-full w-[200%] transition-transform duration-200 ease-(--ease-drawer) motion-reduce:transition-none ${panel.open ? "-translate-x-1/2" : ""}`}
      >
        <div
          ref={levelOne}
          className="h-full w-1/2 overflow-y-auto p-2"
          inert={panel.open}
          aria-hidden={panel.open}
        >
          <SidebarMenu>
            {groups.map((group) =>
              group.kind === "direct" ? (
                group.items.map((item) => (
                  <ItemLink
                    key={item.href}
                    item={item}
                    current={current}
                    onNavigate={onNavigate}
                    tooltip={group.label}
                  />
                ))
              ) : (
                <SidebarMenuItem key={group.id}>
                  <SidebarMenuButton
                    data-group={group.id}
                    isActive={group.id === active}
                    aria-expanded={panel.open && panel.id === group.id}
                    aria-controls={panelId}
                    onClick={() => enter(group)}
                  >
                    <group.icon />
                    <span className="truncate">{group.label}</span>
                    <ChevronRightIcon className="ml-auto" aria-hidden />
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ),
            )}
          </SidebarMenu>
        </div>
        <div
          id={panelId}
          ref={levelTwo}
          className="h-full w-1/2 overflow-y-auto p-2"
          inert={!panel.open}
          aria-hidden={!panel.open}
          role="group"
          aria-label={drillGroup?.label}
          onKeyDown={(e) => {
            if (e.key === "Escape" && panel.open) {
              e.preventDefault();
              e.stopPropagation();
              back();
            }
          }}
        >
          {drillGroup ? (
            <>
              <div className="mb-1 flex items-center gap-1">
                <SidebarMenuButton
                  onClick={back}
                  aria-label="Back to main menu"
                  className="w-auto shrink-0 w-full hover:cursor-pointer"
                >
                  <ChevronLeftIcon aria-hidden />
                  <h2 className="truncate text-sm font-semibold">
                    {drillGroup.label}
                  </h2>
                </SidebarMenuButton>
              </div>
              <GroupItems
                group={drillGroup}
                current={current}
                onNavigate={onNavigate}
              />
            </>
          ) : null}
        </div>
      </div>
    </nav>
  );
}
