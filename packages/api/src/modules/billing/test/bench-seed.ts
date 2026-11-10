import type { Database } from "@flowless/db";
import { sql } from "drizzle-orm";

/*
 * TEST-ONLY bulk seeder for the NF-11 benchmark (P5-8). It writes straight to the Accounts and
 * Metering tables with set-based SQL as the database owner (RLS is bypassed, triggers are
 * switched off for the transaction with session_replication_role = replica), so 100,000
 * accounts with a customer, holder row, service point, installed meter and `months` monthly
 * readings seed in a few minutes instead of hours through the API. The rows have the shape the
 * API writes (status columns as the commands would leave them, a valid `reading_status` row
 * per reading); only the audit and outbox rows of the individual commands are absent. Never
 * import this from production code or the dev seed.
 *
 * Readings: an `initial` reading at install, then one routine reading on the last day of each
 * month ending at `lastPeriod` (+10 units a month on a 6-digit dial), all cleared.
 */
export interface BenchSeed {
  organizationId: string;
  userId: string;
  categoryId: string;
  schemeId: string;
  routeId: string;
  accounts: number;
  /** Routine readings per account (default 12). */
  months?: number;
  /** The month of the last reading, "YYYY-MM" (default 2025-02). */
  lastPeriod?: string;
}

export async function seedBenchAccounts(admin: Database, o: BenchSeed): Promise<void> {
  const months = o.months ?? 12;
  const last = `${o.lastPeriod ?? "2025-02"}-01`;
  const org = o.organizationId;
  await admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(sql`
      create temp table bench_ids on commit drop as
      select i, gen_random_uuid() as customer_id, gen_random_uuid() as account_id, gen_random_uuid() as sp_id,
             gen_random_uuid() as meter_id, gen_random_uuid() as inst_id
        from generate_series(1, ${o.accounts}::int) i`);
    await tx.execute(sql`insert into accounts.customer (id, organization_id, type, name, created_by_user_id)
      select customer_id, ${org}::uuid, 'person', 'Holder ' || i, ${o.userId}::uuid from bench_ids`);
    await tx.execute(sql`insert into accounts.account (id, organization_id, number, customer_id, category_id, commercial_status, service_status, opened_at, created_by_user_id)
      select account_id, ${org}::uuid, 'B' || i, customer_id, ${o.categoryId}::uuid, 'ACTIVE', 'CONNECTED', '2024-01-01', ${o.userId}::uuid from bench_ids`);
    await tx.execute(sql`insert into accounts.account_holder (organization_id, account_id, customer_id, valid_from, created_by_user_id)
      select ${org}::uuid, account_id, customer_id, '2024-01-01', ${o.userId}::uuid from bench_ids`);
    await tx.execute(sql`insert into accounts.service_point (id, organization_id, account_id, address, scheme_id, route_id, connection_status, created_by_user_id)
      select sp_id, ${org}::uuid, account_id, 'Plot ' || i, ${o.schemeId}::uuid, ${o.routeId}::uuid, 'CONNECTED', ${o.userId}::uuid from bench_ids`);
    await tx.execute(sql`insert into metering.meter (id, organization_id, serial, dial_digits, status, kind)
      select meter_id, ${org}::uuid, 'BM-' || i, 6, 'installed', 'customer' from bench_ids`);
    await tx.execute(sql`insert into metering.installation (id, organization_id, meter_id, service_point_id, installed_at)
      select inst_id, ${org}::uuid, meter_id, sp_id, timestamptz '2024-01-01 08:00+00' from bench_ids`);
    await tx.execute(sql`
      create temp table bench_readings on commit drop as
      select gen_random_uuid() as id, b.*, 'initial'::text as purpose, 100::bigint as value, timestamptz '2024-01-01 08:00+00' as read_at
        from bench_ids b
      union all
      select gen_random_uuid(), b.*, 'routine', (100 + 10 * m)::bigint,
             ((date_trunc('month', ${last}::date) - make_interval(months => ${months} - m) + interval '1 month' - interval '1 day')::date + time '08:00')::timestamp at time zone 'UTC'
        from bench_ids b cross join generate_series(1, ${months}::int) m`);
    await tx.execute(sql`insert into metering.reading (id, organization_id, meter_id, installation_id, service_point_id, account_id, value, read_at, recorded_at, source, purpose, fingerprint)
      select id, ${org}::uuid, meter_id, inst_id, sp_id, account_id, value, read_at, read_at, 'technician', purpose, 'bench' from bench_readings`);
    await tx.execute(sql`insert into metering.reading_status (organization_id, reading_id, status, cleared, source)
      select ${org}::uuid, id, 'valid', true, 'system' from bench_readings`);
  });
  await admin.execute(sql`analyze`);
}
