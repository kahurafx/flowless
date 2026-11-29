import type { Transaction } from "@flowless/db";
import { workOrder } from "@flowless/db/schema/work-orders";
import { eq } from "drizzle-orm";

/*
 * A published read for other modules (NF-30): what a job is about, without its rows. Inventory's material
 * charge (I-05) uses it to find the customer account a job's materials belong to: the primary asset is an
 * opaque (module, id) pair that the owning module (Accounts) resolves.
 */
export interface JobSubject {
  workOrderId: string;
  code: string;
  kind: string;
  status: string;
  assetModule: string | null;
  assetId: string | null;
  areaId: string | null;
  routeId: string | null;
  createdAt: Date;
}

export async function jobSubject(tx: Transaction, workOrderId: string): Promise<JobSubject | null> {
  const [row] = await tx
    .select({ id: workOrder.id, code: workOrder.code, kind: workOrder.kind, status: workOrder.status, assetModule: workOrder.assetModule, assetId: workOrder.assetId, areaId: workOrder.areaId, routeId: workOrder.routeId, createdAt: workOrder.createdAt })
    .from(workOrder)
    .where(eq(workOrder.id, workOrderId));
  return row ? { workOrderId: row.id, code: row.code, kind: row.kind, status: row.status, assetModule: row.assetModule, assetId: row.assetId, areaId: row.areaId, routeId: row.routeId, createdAt: row.createdAt } : null;
}
