import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getApiKeys } from "@/data/integrations";
import { formatWhen } from "@/lib/dates";
import { permissionLabel } from "@/lib/permission-labels";
import { API_KEY_STATUS_TONES } from "@/lib/payments-view";
import { CreateKeyDialog, RevokeKeyDialog } from "./key-dialogs";

export const metadata = { title: "API keys" };

// K-11: keys for the read-only public API. A token is shown once, when the key is made.
export default function ApiKeysPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Keys />
    </Suspense>
  );
}

async function Keys() {
  const d = await getApiKeys();
  const labels = Object.fromEntries(d.mine.map((p) => [p, permissionLabel[p]]));
  return (
    <>
      <PageHeader
        title="API keys"
        description="Keys for the read-only public API at /api/v1 (accounts, payments, invoices by account, balance). Each has permissions, an optional expiry and a rate limit. A revoked key is refused on its next request."
        actions={<CreateKeyDialog permissions={d.mine} labels={labels} />}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Name</TableHead>
              <TableHead>Prefix</TableHead>
              <TableHead>Permissions</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Status</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.keys.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                  No keys yet.
                </TableCell>
              </TableRow>
            ) : (
              d.keys.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="font-medium">
                    {k.name}
                    <span className="block text-xs font-normal text-muted-foreground">
                      {k.createdBy ? `by ${k.createdBy}, ` : ""}
                      {formatWhen(k.createdAt, d.locale, d.timeZone, "date")} · {k.rateLimitPerMinute}/min
                    </span>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{k.prefix}</TableCell>
                  <TableCell className="max-w-64 text-xs text-muted-foreground">{k.permissions.map((p) => (permissionLabel as Record<string, string>)[p] ?? p).join(", ")}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{k.lastUsedAt ? formatWhen(k.lastUsedAt, d.locale, d.timeZone) : "Never"}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{k.expiresAt ? formatWhen(k.expiresAt, d.locale, d.timeZone, "date") : "No expiry"}</TableCell>
                  <TableCell>
                    <Badge variant={API_KEY_STATUS_TONES[k.status]}>{k.status[0]!.toUpperCase() + k.status.slice(1)}</Badge>
                  </TableCell>
                  <TableCell className="text-right">{k.status === "active" && <RevokeKeyDialog id={k.id} name={k.name} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
