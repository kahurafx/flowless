"use client";

import { usePathname } from "next/navigation";
import type { Entitlements, Permission } from "@flowless/shared-types";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarRail,
} from "@/components/ui/sidebar";
import { AppNav } from "./app-nav";
import { navFor, type NavScope } from "./nav";
import { OrganizationBadge } from "./organization-badge";
import { UserMenu } from "./user-menu";

export function AppSidebar({
  entitlements,
  permissions,
  scope,
  organization,
  user,
}: {
  entitlements: Entitlements;
  permissions: readonly Permission[];
  scope: NavScope;
  organization: { name: string; code: string };
  user: { name: string; email: string };
}) {
  
  const pathname = usePathname();
  const items = navFor(entitlements, permissions, scope);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <OrganizationBadge organization={organization} />
      </SidebarHeader>
      <SidebarContent className="overflow-hidden">
        <AppNav items={items} pathname={pathname} />
      </SidebarContent>
      <SidebarFooter>
        <UserMenu user={user} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
