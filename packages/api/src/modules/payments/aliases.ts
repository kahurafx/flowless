import type { Transaction } from "@flowless/db";
import { paymentAlias, paymentEvent } from "@flowless/db/schema/payments";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { EventRow } from "./store";

/*
 * One payment, several references (P6-5). An STK push is recorded under its CheckoutRequestID;
 * the same money is reported under the M-Pesa receipt number, by the STK callback and, for a
 * paybill, also by a C2B confirmation. The receipt number is stored as an alias of the STK
 * payment, so a C2B confirmation carrying it is a repeat, never a second payment.
 */

export const normalizeReference = (value: string) => value.trim();

/** The payment a reference is an alias of, if any. */
export async function paymentByAlias(tx: Transaction, reference: string): Promise<EventRow | undefined> {
  const [row] = await tx
    .select({ event: paymentEvent })
    .from(paymentAlias)
    .innerJoin(paymentEvent, and(eq(paymentEvent.organizationId, paymentAlias.organizationId), eq(paymentEvent.id, paymentAlias.paymentEventId)))
    .where(eq(paymentAlias.reference, normalizeReference(reference)));
  return row?.event;
}

/** An original payment recorded under this reference in any channel. */
export async function originalByReference(tx: Transaction, reference: string): Promise<EventRow | undefined> {
  const [row] = await tx
    .select()
    .from(paymentEvent)
    .where(and(eq(paymentEvent.providerReference, normalizeReference(reference)), isNull(paymentEvent.duplicateOfEventId)))
    .orderBy(paymentEvent.recordedAt)
    .limit(1);
  return row;
}

/** Remembers other references of a payment; a reference that already belongs to a payment is left alone. */
export async function recordAliases(tx: Transaction, organizationId: string, eventId: string, references: readonly string[] | undefined, kind = "receipt_number"): Promise<void> {
  for (const reference of new Set((references ?? []).map(normalizeReference).filter(Boolean))) {
    await tx.insert(paymentAlias).values({ organizationId, paymentEventId: eventId, reference, kind }).onConflictDoNothing();
  }
}

/**
 * A C2B confirmation that looks like the money of an STK push which polling completed, before
 * its receipt number was known: same amount and account within a day, and the push has no
 * alias. It is held for a person (suspense) instead of being posted twice.
 */
export async function suspectedStkDuplicate(tx: Transaction, organizationId: string, event: EventRow): Promise<EventRow | undefined> {
  if (event.channel !== "mpesa_c2b" || !event.accountReference) return undefined;
  const rows = await tx.execute<{ id: string }>(sql`
    select e.id from payments.payment_event e
     where e.organization_id = ${organizationId}
       and e.channel = 'mpesa_stk' and e.duplicate_of_event_id is null
       and e.amount = ${event.amount} and e.currency = ${event.currency}
       and upper(btrim(coalesce(e.account_reference, ''))) = upper(btrim(${event.accountReference}))
       and e.recorded_at > now() - interval '24 hours'
       and exists (
         select 1 from payments.payment_transition r
          where r.organization_id = e.organization_id and r.payment_event_id = e.id
            and r.to_state = 'received' and r.detail ->> 'via' = 'polling')
       and not exists (select 1 from payments.payment_alias a where a.organization_id = e.organization_id and a.payment_event_id = e.id)
     order by e.recorded_at desc
     limit 1`);
  const id = rows[0]?.id;
  if (!id) return undefined;
  const [row] = await tx.select().from(paymentEvent).where(eq(paymentEvent.id, id));
  return row;
}
