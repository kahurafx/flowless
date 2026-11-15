import type { Transaction } from "@flowless/db";
import { account, servicePoint } from "@flowless/db/schema/accounts";
import type { CommercialStatus } from "@flowless/shared-types";
import { and, asc, isNotNull, sql } from "drizzle-orm";
import { readSetting } from "../../kernel/config-store";
import { inIds } from "../../kernel/report-builder";
import { statusRulesSetting } from "./settings";
import { chargesApplying } from "./status-rules";

/**
 * Published read for NRW (R-01): which accounts and service points sit in each DMA, as they are NOW. Accounts keeps no
 * as-of history of a service point's DMA, so a relocation inside a window is a known inaccuracy: a customer who moved
 * from DMA 1 to DMA 2 during the window counts wholly in DMA 2. Whether a service point is metered is Metering's fact
 * (`installedMeters`), not Accounts'; the category is Tariffs' opaque id. No scope is applied: this is an aggregate
 * input for a whole organization, and the caller (NRW) decides who may see what it derives.
 */
export interface DmaServicePoint {
  dmaId: string;
  servicePointId: string;
  accountId: string;
  accountNumber: string;
  categoryId: string | null;
  connectionStatus: string;
  commercialStatus: CommercialStatus;
  serviceStatus: string;
  /** C-04: does the organization bill consumption for an account in this state? */
  billsConsumption: boolean;
}

/** Every service point placed in a DMA (all of them, or only `dmaIds`), by DMA, account number and service point. */
export async function dmaMembership(tx: Transaction, filter: { dmaIds?: readonly string[] } = {}): Promise<DmaServicePoint[]> {
  if (filter.dmaIds && filter.dmaIds.length === 0) return [];
  const rules = (await readSetting(tx, statusRulesSetting)).value;
  const rows = await tx
    .select({
      dmaId: servicePoint.dmaId,
      sp: servicePoint.id,
      accountId: account.id,
      number: account.number,
      categoryId: account.categoryId,
      connectionStatus: servicePoint.connectionStatus,
      commercial: account.commercialStatus,
      service: account.serviceStatus,
    })
    .from(servicePoint)
    .innerJoin(account, and(sql`${account.organizationId} = ${servicePoint.organizationId}`, sql`${account.id} = ${servicePoint.accountId}`))
    .where(and(isNotNull(servicePoint.dmaId), filter.dmaIds ? inIds(sql`${servicePoint.dmaId}`, filter.dmaIds) : undefined))
    .orderBy(asc(servicePoint.dmaId), asc(account.number), asc(servicePoint.id));
  return rows.map((r) => ({
    dmaId: r.dmaId!,
    servicePointId: r.sp,
    accountId: r.accountId,
    accountNumber: r.number,
    categoryId: r.categoryId,
    connectionStatus: r.connectionStatus,
    commercialStatus: r.commercial,
    serviceStatus: r.service,
    billsConsumption: chargesApplying(rules, r.commercial, r.service).billsConsumption,
  }));
}
