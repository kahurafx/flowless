import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

/* The staff receipt names who held the account when the money was paid (P-10, C-10), not who holds it now. */

const api = vi.hoisted(() => ({ get: vi.fn(), holders: vi.fn(), customer: vi.fn() }));

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/data/accounts", () => ({ accountNumberFrom: (s: string) => s }));
vi.mock("@/data/billing", () => ({ STATEMENT_LIMIT: 1000 }));
vi.mock("@/data/session", () => ({
  getApi: async () => ({ api: { payments: { get: api.get }, accounts: { holders: { list: api.holders }, customers: { get: api.customer } } } }),
  getSession: async () => ({ organization: { name: "Maji Safi", settings: { locale: "en-KE", timeZone: "Africa/Nairobi" } } }),
}));

const { staffReceiptPdf } = await import("./staff");

const text = (pdf: Buffer) =>
  [...pdf.toString("latin1").matchAll(/stream\n([\s\S]*?)\nendstream/g)]
    .flatMap((s) => [...inflateSync(Buffer.from(s[1]!, "latin1")).toString("latin1").matchAll(/\[([^\]]*)\] TJ/g)])
    .map((m) => [...m[1]!.matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1]!, "hex").toString("latin1")).join(""));

async function receiptOn(occurredAt: string) {
  api.get.mockResolvedValue({
    payment: { accountId: "acc", accountNumber: "A-1", customerName: "New Holder", occurredAt: new Date(occurredAt), amount: 100n, currency: "KES", channel: "cash", providerReference: "REF", state: "allocated" },
    receipt: { number: "RCT-1", issuedAt: new Date(occurredAt) },
  });
  const response = await staffReceiptPdf(new Request("http://x/pdf"), "11111111-1111-4111-8111-111111111111");
  return text(Buffer.from(await response.arrayBuffer()));
}

describe("staffReceiptPdf", () => {
  it("names the holder on the organization's day of the payment", async () => {
    api.holders.mockResolvedValue([
      { customerId: "old", validFrom: "2026-01-01" },
      { customerId: "new", validFrom: "2026-06-01" },
    ]);
    api.customer.mockResolvedValue({ name: "Old Holder" });
    expect(await receiptOn("2026-05-31T20:00:00Z")).toContain("Old Holder");
    // 31 May in UTC is already 1 June in Nairobi.
    expect(await receiptOn("2026-05-31T22:00:00Z")).toContain("New Holder");
    // Before the first period it is the first holder's.
    expect(await receiptOn("2025-12-01T09:00:00Z")).toContain("Old Holder");
  });

  it("leaves the name out rather than give the present holder's when the holders cannot be read", async () => {
    api.holders.mockRejectedValue(Object.assign(new Error("no"), { code: "FORBIDDEN" }));
    const shown = await receiptOn("2026-05-31T20:00:00Z");
    expect(shown).toContain("Account A-1");
    expect(shown).not.toContain("New Holder");
  });
});
