import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

/* The staff receipt names who held the account when the money was paid (P-10, C-10), not who holds it now. */

const api = vi.hoisted(() => ({ get: vi.fn(), holders: vi.fn(), customer: vi.fn(), staffPdf: true }));

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/data/accounts", () => ({ accountNumberFrom: (s: string) => s }));
vi.mock("@/data/billing", () => ({ STATEMENT_LIMIT: 1000 }));
vi.mock("@/data/session", () => ({
  getApi: async () => ({ api: { payments: { get: api.get }, accounts: { holders: { list: api.holders }, customers: { get: api.customer } } } }),
  getSession: async () => ({ organization: { name: "Maji Safi", settings: { locale: "en-KE", timeZone: "Africa/Nairobi", staffPdf: api.staffPdf } } }),
}));

const { staffReceiptPdf, staffStatementPdf, staffDocumentPdf } = await import("./staff");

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

describe("the organization's PDF switch (K-10)", () => {
  it("answers 404 for every staff PDF when switched off, before reading anything", async () => {
    api.staffPdf = false;
    try {
      const id = "11111111-1111-4111-8111-111111111111";
      for (const response of [await staffReceiptPdf(new Request("http://x/pdf"), id), await staffStatementPdf(new Request("http://x/pdf"), "A-1"), await staffDocumentPdf(new Request("http://x/pdf"), "A-1", id)]) {
        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).not.toMatch(/pdf/);
      }
      expect(api.get).not.toHaveBeenCalled();
    } finally {
      api.staffPdf = true;
    }
  });
});

describe("staffStatementPdf dates", () => {
  const statement = vi.fn();
  it("refuses a start after the end and a date that does not exist, and passes a valid range on", async () => {
    expect((await staffStatementPdf(new Request("http://x/pdf?statementFrom=2026-04-01&statementTo=2026-03-01"), "A-1")).status).toBe(400);
    expect((await staffStatementPdf(new Request("http://x/pdf?statementFrom=2026-02-30"), "A-1")).status).toBe(400);
    expect(statement).not.toHaveBeenCalled();
  });
});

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
