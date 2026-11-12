import { organizationSettings, type Transaction } from "@flowless/db";
import { item } from "@flowless/db/schema/inventory";
import { TRPCError } from "@trpc/server";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { readSetting } from "../../kernel/config-store";
import { formatQuantity, roundDiv, UNIT } from "./quantity";
import { valuationSetting } from "./settings";
import { listPositions, type PositionLine } from "./store";

/*
 * The valuation report (I-01), computed from the movement log: for each item the quantity held and the
 * money it stands for, in stores and in custody. A quantity item's value is the sum of the frozen line values
 * on its locations (weighted average, rounded once per line when each line was written); a serial item's is
 * the sum of the unit costs of units still held. Units installed or retired have left the books. Every
 * figure is derived on read; nothing is stored.
 */

export const valuationInput = z.object({
  itemId: z.uuid().optional(),
  /** Per-location lines under each item. */
  locations: z.boolean().default(false),
});

export async function valuationReport(tx: Transaction, input: z.infer<typeof valuationInput>) {
  const [settings] = await tx.select({ currency: organizationSettings.currency }).from(organizationSettings);
  if (!settings) throw new TRPCError({ code: "NOT_FOUND", message: "Organization settings not found" });
  const method = (await readSetting(tx, valuationSetting)).value.method;
  const items = await tx.select().from(item).where(input.itemId ? eq(item.id, input.itemId) : undefined).orderBy(asc(item.code));
  const positions = await listPositions(tx, input.itemId ? { itemIds: [input.itemId] } : {});
  const byItem = new Map<string, PositionLine[]>();
  for (const p of positions) byItem.set(p.itemId, [...(byItem.get(p.itemId) ?? []), p]);

  let total = 0n;
  const rows = items.flatMap((i) => {
    const lines = byItem.get(i.id) ?? [];
    if (lines.length === 0) return [];
    const quantity = lines.reduce((a, l) => a + l.quantity, 0n);
    const value = lines.reduce((a, l) => a + l.value, 0n);
    total += value;
    return [
      {
        itemId: i.id,
        code: i.code,
        name: i.name,
        unit: i.unit,
        tracking: i.tracking,
        quantity: formatQuantity(quantity),
        value,
        /** Minor units per whole unit, rounded half up. Null when nothing is held. */
        averageCost: quantity > 0n ? roundDiv(value * UNIT, quantity) : null,
        inStores: formatQuantity(lines.filter((l) => l.locationKind === "store").reduce((a, l) => a + l.quantity, 0n)),
        inCustody: formatQuantity(lines.filter((l) => l.locationKind === "holder").reduce((a, l) => a + l.quantity, 0n)),
        locations: input.locations
          ? lines.map((l) => ({
              locationId: l.locationId,
              kind: l.locationKind,
              storeCode: l.storeCode,
              holder: l.holderKind && l.holderId ? { kind: l.holderKind, id: l.holderId } : null,
              quantity: formatQuantity(l.quantity),
              value: l.value,
            }))
          : [],
      },
    ];
  });
  return { currency: settings.currency, method, rows, totalValue: total };
}
