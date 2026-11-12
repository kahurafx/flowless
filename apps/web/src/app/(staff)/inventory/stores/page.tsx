import Link from "next/link";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getStoresPage } from "@/data/inventory";
import { EditStoreDialog, NewStoreDialog } from "../inventory-buttons";

export const metadata = { title: "Stores and holders" };

// I-01, I-02: stores hold stock; crews and people hold it in custody. A holder is created the first time stock is issued to them.
export default function StoresPage() {
  return (
    <>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Stores />
      </Suspense>
    </>
  );
}

async function Stores() {
  const d = await getStoresPage();
  return (
    <>
      <PageHeader title="Stores and holders" description="Stores hold stock. Crews and people hold it in custody once it is issued to them; custody is worked out from the movement log, so a holder shows here while they hold something." actions={d.can.manage && <NewStoreDialog />} />
      <h2 className="mb-2 font-semibold">Stores</h2>
      <div className="mb-8 overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Code</TableHead>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col" className="text-right">Items held</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.stores.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No stores yet. {d.can.manage ? "Create one before receiving stock." : ""}
                </TableCell>
              </TableRow>
            ) : (
              d.stores.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-mono text-xs">
                    <Link href={`/inventory/stock?store=${s.id}`} className="text-primary hover:underline">
                      {s.code}
                    </Link>
                  </TableCell>
                  <TableCell>{s.name}</TableCell>
                  <TableCell className="text-right tabular-nums">{s.lines}</TableCell>
                  <TableCell>{s.active ? <Badge variant="outline">In use</Badge> : <Badge variant="secondary">Out of use</Badge>}</TableCell>
                  <TableCell className="text-right">{d.can.manage && <EditStoreDialog id={s.id} code={s.code} name={s.name} active={s.active} />}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <h2 className="mb-2 font-semibold">Holders with stock</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col">Holder</TableHead>
              <TableHead scope="col">Kind</TableHead>
              <TableHead scope="col" className="text-right">Items held</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.holders.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={3} className="h-24 text-center text-muted-foreground">
                  Nobody holds stock right now.
                </TableCell>
              </TableRow>
            ) : (
              d.holders.map((h) => (
                <TableRow key={h.key}>
                  <TableCell className="font-medium">{h.label}</TableCell>
                  <TableCell>{h.kind === "crew" ? "Crew" : "Person"}</TableCell>
                  <TableCell className="text-right tabular-nums">{h.lines}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <p className="mt-3 text-sm text-muted-foreground">
        See what each holds on <Link href="/inventory/stock" className="text-primary hover:underline">Stock</Link>.
      </p>
    </>
  );
}
