import { MapPinnedIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getTiersPage } from "@/data/gis-network";
import { TiersAdmin } from "./tiers-admin";

export const metadata = { title: "Tiers and subnetworks" };

// G-01, G-03: network configuration. Changing it needs `gis:configure`; members who can read the network see it read-only.
export default function TiersPage() {
  return (
    <>
      <PageHeader
        title="Tiers and subnetworks"
        description="How the network is layered, and which parts of it each controller feeds. Every change is audited."
        actions={
          <Button variant="outline" render={<Link href="/map" />}>
            <MapPinnedIcon />
            Network map
          </Button>
        }
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Tiers />
      </Suspense>
    </>
  );
}

async function Tiers() {
  const d = await getTiersPage();
  return <TiersAdmin tiers={d.tiers} subnetworks={d.subnetworks} controllers={d.controllerChoices} canConfigure={d.can.configure} locale={d.locale} timeZone={d.timeZone} />;
}
