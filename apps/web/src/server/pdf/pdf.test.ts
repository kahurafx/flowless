import { formatMoney } from "@flowless/shared-types";
import { describe, expect, it } from "vitest";
import { billPdf, receiptPdf, statementPdf, type PdfContext } from "./documents";
import { printable, renderPdf, type PdfModel } from "./render";
import { errorResponse, pdfResponse, safeFilename } from "./respond";

/** Every piece of text drawn, one string per draw call (pdfkit writes it as hex in `TJ` arrays). */
function drawn(pdf: Buffer): string[] {
  const raw = pdf.toString("latin1");
  return [...raw.matchAll(/\[([^\]]*)\] TJ/g)].map((m) => [...m[1]!.matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1]!, "hex").toString("latin1")).join(""));
}
const pageCount = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length ?? 0;
const render = (model: PdfModel) => renderPdf(model, { compress: false });

const context: PdfContext = {
  lang: "en",
  sender: { name: "Maji Safi Water", phone: "0700 000 000" },
  format: { money: (v, c) => formatMoney({ amountMinor: v, currency: c }, "en-KE"), day: (d) => d, moment: (d) => d.toISOString() },
};
const statement = (rows: number, extra: Partial<Parameters<typeof statementPdf>[1]> = {}) =>
  statementPdf(context, {
    customerName: "Wanjiku Kamau",
    accountNumber: "A-001",
    currency: "KES",
    createdAt: new Date("2026-12-01T09:00:00Z"),
    openingBalance: 0n,
    closingBalance: BigInt(rows) * 100n,
    truncated: false,
    items: Array.from({ length: rows }, (_, i) => ({ date: "2026-11-01", type: "invoice" as const, documentNumber: `INV-${String(i).padStart(6, "0")}`, amount: 100n, runningBalance: BigInt(i + 1) * 100n })),
    ...extra,
  });
const bill = (name: string, lines = 1, voided = false) =>
  billPdf(context, {
    billedTo: { name, accountNumber: "A-001" },
    bill: {
      kind: "invoice",
      number: "INV-000001",
      issuedOn: "2026-11-01",
      dueOn: "2026-11-15",
      periodFrom: "2026-10-01",
      periodTo: "2026-10-31",
      currency: "KES",
      total: 900_719_925_474_099_312n,
      outstanding: 0n,
      voided,
      lines: Array.from({ length: lines }, (_, i) => ({ description: `Line ${i}`, units: "1", rate: 100n, amount: 100n })),
    },
  });

describe("renderPdf", () => {
  it("makes a complete one-page document with the amounts exact", async () => {
    const pdf = await render(bill("Wanjiku Kamau"));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1").trimEnd().endsWith("%%EOF")).toBe(true);
    expect(pageCount(pdf)).toBe(1);
    const text = drawn(pdf);
    expect(text).toContain("Bill INV-000001");
    expect(text).toContain("Page 1 of 1");
    // Past the largest safe integer, so a float anywhere would change it.
    expect(text.join(" ")).toContain("9,007,199,254,740,993.12");
    expect(text.join(" ")).not.toContain("could not be printed");
  });

  it("runs many rows onto numbered pages, repeats the header and drops none", async () => {
    const pdf = await render(statement(400));
    const pages = pageCount(pdf);
    expect(pages).toBeGreaterThan(5);
    const text = drawn(pdf);
    for (let i = 0; i < 400; i++) expect(text).toContain(`Invoice INV-${String(i).padStart(6, "0")}`);
    expect(text.filter((s) => s === "What happened")).toHaveLength(pages);
    expect(text).toContain(`Page ${pages} of ${pages}`);
  });

  it("keeps every character of a very long name and of a row longer than a page", async () => {
    const name = `${"Wanjiru ".repeat(80)}${"X".repeat(600)}`;
    const model = bill(name);
    const long = "word ".repeat(1500).trim();
    const pdf = await render({ ...model, table: { ...model.table!, rows: [[long, "1", "", "END"]] } });
    const all = drawn(pdf).join("");
    expect(all.match(/X/g)!.length).toBeGreaterThanOrEqual(600);
    expect(all.match(/word/g)).toHaveLength(1500);
    expect(all).toContain("END");
    expect(pageCount(pdf)).toBeGreaterThan(1);
  });

  it("does not fail on characters the fonts lack, and says that it changed them", async () => {
    const pdf = await render(bill("Мария 王小明 محمد 🚰 Ngũgĩ"));
    const all = drawn(pdf).join("\n");
    expect(all).toContain("????? ??? ???? ? Ngugi");
    expect(all).toContain("could not be printed");
  });

  it("marks a cancelled document under the title and on every page", async () => {
    const pdf = await render(bill("A", 120, true));
    const marks = drawn(pdf).filter((s) => s.startsWith("CANCELLED"));
    expect(marks).toHaveLength(pageCount(pdf) + 1);
  });
});

describe("printable", () => {
  it("keeps Windows-1252 text and maps the spaces and signs Intl writes", () => {
    expect(printable("Ng’ang’a – €½ é")).toEqual({ text: "Ng’ang’a – €½ é", replaced: false });
    expect(printable("−1 000‎")).toEqual({ text: "-1 000", replaced: false });
    expect(printable("Ngũgĩ")).toEqual({ text: "Ngugi", replaced: true });
  });
});

describe("documents", () => {
  it("says a statement is incomplete before and after the rows, with today's balance", async () => {
    const text = drawn(await render(statement(2, { truncated: true, currentBalance: 12_345n }))).join(" ");
    expect(text.match(/more entries than one statement can hold/g)).toHaveLength(2);
    expect(text).toContain("Balance owed now");
    expect(text).toContain("123.45");
    expect(drawn(await render(statement(2))).join(" ")).not.toContain("can hold");
  });

  it("says so when a statement is empty", async () => {
    expect(drawn(await render(statement(0, { closingBalance: null })))).toContain("Nothing happened on this account in these dates.");
  });

  it("marks a reversed payment's receipt, in the customer's language", async () => {
    const input = { customerName: "A", accountNumber: "A-1", number: "RCT-1", issuedAt: new Date(0), paidAt: new Date(0), amount: 500n, currency: "KES", channel: "M-Pesa", reference: "QWE", reversed: true };
    expect(receiptPdf(context, input).mark).toMatch(/^PAYMENT REVERSED/);
    expect(receiptPdf({ ...context, lang: "sw" }, input).mark).toMatch(/^MALIPO YAMERUDISHWA/);
    expect(receiptPdf(context, { ...input, reversed: false }).mark).toBeUndefined();
  });
});

describe("responses", () => {
  it("keeps filenames to safe characters", () => {
    expect(safeFilename("receipt-RCT/000 1")).toBe("receipt-RCT-000-1.pdf");
    expect(safeFilename('../a"\r\nSet-Cookie: x')).toBe("a-Set-Cookie-x.pdf");
    expect(safeFilename("王")).toBe("document.pdf");
    expect(safeFilename("x".repeat(500))).toHaveLength(104);
  });

  it("opens inline, downloads on request, and is never cached", async () => {
    const preview = await pdfResponse(new Request("http://x/pdf"), bill("A"), "INV-1");
    expect(preview.headers.get("content-disposition")).toBe('inline; filename="INV-1.pdf"');
    expect(preview.headers.get("content-type")).toBe("application/pdf");
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    const download = await pdfResponse(new Request("http://x/pdf?download=1"), bill("A"), "INV-1");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="INV-1.pdf"');
  });

  it("answers a refusal with its status and nothing about the error", async () => {
    const refusal = errorResponse(Object.assign(new Error("secret detail"), { code: "NOT_FOUND" }));
    expect(refusal.status).toBe(404);
    expect(await refusal.text()).toBe("Not found");
    const log = console.error;
    console.error = () => {};
    const failure = errorResponse(new Error("secret detail"));
    console.error = log;
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain("secret");
  });
});
