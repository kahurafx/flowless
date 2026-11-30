import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { listTeam } from "@/data/team";
import { TeamManager } from "./team-manager";

export const metadata = { title: "Team and permissions" };

// `?member=<id>` opens that member's panel, for links from exceptions and messages about them.
export default function TeamPage({ searchParams }: PageProps<"/settings/team">) {
  return (
    <>
      <PageHeader
        title="Team and permissions"
        description="Each role comes with a set of permissions. Give someone more when their work needs it, whatever their role."
      />
      <Suspense fallback={<Skeleton className="h-72" />}>
        <Team searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Team({ searchParams }: Pick<PageProps<"/settings/team">, "searchParams">) {
  const [{ member }, team] = await Promise.all([searchParams, listTeam()]);
  const initialMemberId = team.members.find((m) => m.userId === member)?.userId ?? null;
  // Remount when the link changes, so the panel follows it.
  return <TeamManager key={initialMemberId ?? ""} {...team} initialMemberId={initialMemberId} />;
}
