import { ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { ListFilters } from "@/components/list-filters";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getPortalAdmin } from "@/data/portal";
import { portalSignInPath } from "@/lib/portal-view";
import { BrandingEditor } from "./branding-editor";

export const metadata = { title: "Customer portal" };

// U-01: the sign-in address, branding, and a customer search to reach claim codes and linked phones.
export default function PortalAdminPage({ searchParams }: PageProps<"/portal-admin">) {
  return (
    <>
      <PageHeader
        title="Customer portal"
        description="What customers see when they sign in, and the help staff give those who cannot: claim codes for customers without a usable phone, and unlinking or disabling a phone that changed hands."
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Admin searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Admin({ searchParams }: { searchParams: PageProps<"/portal-admin">["searchParams"] }) {
  const params = await searchParams;
  const d = await getPortalAdmin({ q: typeof params.q === "string" ? params.q : undefined });
  const path = portalSignInPath(d.organization.code);
  return (
    <div className="grid max-w-4xl gap-6">
      <section className="grid gap-2 rounded-xl border bg-card p-4">
        <h2 className="text-lg font-semibold">Sign-in address</h2>
        <p className="text-sm text-muted-foreground">Give customers this address (print it on bills and at the office). They sign in with their phone and a one-time code.</p>
        <p className="flex flex-wrap items-center gap-2">
          <code className="break-all rounded-lg bg-muted p-2 text-sm">{`${d.origin}${path}`}</code>
          <Button variant="outline" size="sm" render={<Link href={path} target="_blank" />}>
            <ExternalLinkIcon />
            Open
          </Button>
        </p>
        {d.can.settings && (
          <p className="text-sm">
            Limits, complaint categories and reading-dispute rules are on the{" "}
            <Link href="/settings/portal" className="text-primary hover:underline">
              portal settings
            </Link>
            .
          </p>
        )}
      </section>

      <BrandingEditor branding={d.branding} canEdit />

      <section className="grid gap-3">
        <h2 className="text-lg font-semibold">Claim codes and linked phones</h2>
        <p className="text-sm text-muted-foreground">Find the customer to issue a claim code or to see which phones can sign in for them.</p>
        <ListFilters search={{ placeholder: "Name, phone, email or ID number" }} />
        {d.searched && (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Customer</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="w-0" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.customers.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={3} className="h-20 text-center text-muted-foreground">
                      No customer matches.
                    </TableCell>
                  </TableRow>
                ) : (
                  d.customers.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="font-medium">{c.name}</TableCell>
                      <TableCell className="capitalize text-muted-foreground">{c.type}</TableCell>
                      <TableCell className="text-right">
                        <Button variant="outline" size="sm" render={<Link href={`/portal-admin/customers/${c.id}`} />}>
                          Portal access
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}
