import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getProfile } from "@/data/profile";
import { PhoneForm } from "./phone-form";

export const metadata = { title: "Your profile" };

// K-07: open to every signed-in staff member, from the user menu. No permission is asked.
export default function ProfilePage() {
  return (
    <>
      <PageHeader title="Your profile" description="Your details in this organization." />
      <Suspense fallback={<Skeleton className="h-64 max-w-2xl" />}>
        <Profile />
      </Suspense>
    </>
  );
}

async function Profile() {
  const me = await getProfile();
  const facts: [string, string][] = [
    ["Name", me.name],
    ["Role", me.roles || "No role"],
    ["Organization", me.organization],
  ];
  return (
    <div className="grid max-w-2xl gap-6">
      <dl className="grid gap-2 rounded-xl border bg-card p-4 text-sm">
        {facts.map(([label, value]) => (
          <div key={label} className="flex gap-2">
            <dt className="w-28 shrink-0 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <section className="rounded-xl border bg-card p-4">
        <PhoneForm phone={me.phone} />
      </section>
    </div>
  );
}
