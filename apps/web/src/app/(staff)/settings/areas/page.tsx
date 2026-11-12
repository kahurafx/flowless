import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getHierarchy } from "@/data/hierarchy";
import { getSession } from "@/data/session";
import { AreasManager } from "./areas-manager";

export const metadata = { title: "Areas and routes" };

export default function AreasPage() {
  return (
    <>
      <PageHeader
        title="Areas and routes"
        description="Schemes, zones, sub-zones and DMAs, and the routes your readers walk. Members can be limited to any of them."
      />
      <Suspense fallback={<Skeleton className="h-80" />}>
        <Hierarchy />
      </Suspense>
    </>
  );
}

async function Hierarchy() {
  const [{ areas, routes, canManage }, { organization, access }] = await Promise.all([getHierarchy(), getSession()]);
  // The walking order is Accounts' (service points): offered with that module and `accounts:read`; saving needs `accounts:update`.
  const canOrder = organization.entitlements.includes("accounts") && access.permissions.includes("accounts:read");
  return <AreasManager areas={areas} routes={routes} canManage={canManage} canOrder={canOrder} />;
}
