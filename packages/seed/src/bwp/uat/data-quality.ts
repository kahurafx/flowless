// The data-quality gaps of U-112 and the phone cases of U-100 and U-602, on a handful of billed accounts.
import { scenarioId } from "../scenarios-plan";
import type { Uat } from "./shared";

/** What U-100 calls a placeholder, and a national id (made up) shared by two customers. */
export const PLACEHOLDER_PHONE = "25400000000";
const SHARED_ID = "99000001";

export async function seedDataQuality(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const gaps = picks.dataQuality;
  const clerk = () => ctx.as("wairimu");

  for (const [numbers, placeholder] of [[gaps.noPhone, false], [gaps.placeholderPhone, true]] as const) {
    for (const number of numbers) {
      const account = await uat.account(number);
      const { contacts } = await ctx.api.accounts.customers.get({ id: account.customerId });
      const phones = contacts.filter((c) => c.channel === "phone");
      for (const c of phones.filter((c) => c.normalized !== null)) await (await clerk()).accounts.contacts.remove({ id: c.id });
      if (placeholder && !phones.some((c) => c.isPlaceholder)) {
        await (await clerk()).accounts.contacts.add({ customerId: account.customerId, channel: "phone", value: PLACEHOLDER_PHONE, isPrimary: false });
      }
    }
  }

  for (const number of gaps.noCoordinates) {
    const account = await uat.account(number);
    const { servicePoints } = await ctx.api.accounts.get({ id: account.id });
    if (servicePoints[0]!.location) await (await clerk()).accounts.servicePoints.update({ id: account.servicePointId, patch: { location: null } });
  }

  for (const number of gaps.sharedNationalId) {
    const account = await uat.account(number);
    const customer = await ctx.api.accounts.customers.get({ id: account.customerId });
    if (!customer.nationalId) await (await clerk()).accounts.customers.update({ id: account.customerId, patch: { nationalId: SHARED_ID } });
  }

  // The point stays in its zone but is keyed to a route of another zone.
  const wrong = await uat.account(gaps.wrongRoute);
  const planned = uat.source.plan.accounts.find((a) => a.number === wrong.number)!;
  const routes = uat.source.plan.routes;
  const own = routes.find((r) => r.name === planned.route)!;
  const other = routes.filter((r) => r.routeCode !== own.routeCode).at(-1)!;
  const point = (await ctx.api.accounts.get({ id: wrong.id })).servicePoints[0]!;
  if (point.routeId === (await uat.routeId(own.routeCode))) {
    await (await clerk()).accounts.servicePoints.update({ id: wrong.servicePointId, patch: { routeId: await uat.routeId(other.routeCode) } });
  }

  const bare = await uat.account(gaps.noMeter);
  const open = (await ctx.api.metering.installations.list({ servicePointId: bare.servicePointId })).find((i) => !i.removedAt);
  if (open) {
    await (await ctx.as("kimani")).metering.installations.remove({
      id: scenarioId("remove-meter"),
      meterId: open.meterId,
      removedAt: new Date(),
      to: "in_stock",
      reason: "Meter taken out for testing (UAT data: an active account without a meter)",
    });
  }

  const nameOnly = (numbers: readonly string[]) => numbers.join(", ");
  sheet.add("U-100", "wairimu", `Placeholder phone ${PLACEHOLDER_PHONE} (shows as no phone): ${nameOnly(gaps.placeholderPhone)}; search by name using the name on that account`);
  sheet.add(
    "U-112",
    "wairimu",
    `No phone: ${nameOnly(gaps.noPhone)}. Placeholder: ${nameOnly(gaps.placeholderPhone)}. No coordinates: ${nameOnly(gaps.noCoordinates)}. Same national id ${SHARED_ID}: ${nameOnly(gaps.sharedNationalId)}. Route ${other.routeCode} on a point of ${own.zoneCode}: ${gaps.wrongRoute}. Active without a meter: ${gaps.noMeter}`,
  );
  sheet.add("U-101", "wairimu", `A national id that already exists: ${SHARED_ID} (accounts ${nameOnly(gaps.sharedNationalId)})`);
  sheet.add("U-602", "wairimu", `Communications, Fallback: accounts ${nameOnly(gaps.noPhone)} (no phone) and ${nameOnly(gaps.placeholderPhone)} (placeholder)`);
}
