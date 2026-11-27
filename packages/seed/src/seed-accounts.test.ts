// Which fixed charges the seeded categories carry; the API is a stub, nothing is written.
import { describe, expect, it } from "vitest";
import { seedTariffs } from "./seed-accounts";

type Assignment = { categoryId: string; standingChargeItemId: string | null; meterRentItemId: string | null };

async function assignments(options: Parameters<typeof seedTariffs>[1]) {
  const made: Assignment[] = [];
  const api = {
    tariffs: {
      list: async () => [],
      create: async ({ name }: { name: string }) => ({ id: name }),
      addVersion: async () => undefined,
      chargeItems: {
        get: async () => ({ id: "item", amounts: [{}, {}] }),
        list: async () => ["standing_charge", "meter_rent"].map((code) => ({ code, id: code })),
      },
      categories: {
        list: async () => ["domestic", "institution", "kiosk"].map((code) => ({ id: code, code })),
        get: async () => ({ history: [] }),
        assignTariff: async (input: Assignment) => void made.push(input),
      },
      invoiceTypes: { list: async () => [] },
    },
  };
  await seedTariffs(api as unknown as Parameters<typeof seedTariffs>[0], options);
  return Object.fromEntries(made.map((a) => [a.categoryId, [a.standingChargeItemId, a.meterRentItemId]]));
}

describe("seeded fixed charges", () => {
  it("puts the standing charge and meter rent on MAJISAFI's recurring categories", async () => {
    expect(await assignments({})).toEqual({ domestic: ["standing_charge", "meter_rent"], institution: ["standing_charge", "meter_rent"], kiosk: [null, null] });
  });

  it("leaves meter rent off when asked, as for BWP", async () => {
    expect(await assignments({ meterRent: false })).toEqual({ domestic: ["standing_charge", null], institution: ["standing_charge", null], kiosk: [null, null] });
  });
});
