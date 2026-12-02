// Billing (U-023, U-024, U-403 to U-415, B-11, B-19): notes waiting and issued on real October bills, and an
// open revenue-protection case. Bills a tester re-bills or credits are left untouched. Nothing posts late fees
// in the product, so none are seeded.
import { fromMinor } from "../balances";
import { scenarioId } from "../scenarios-plan";
import type { Uat } from "./shared";

/** Every approval, waiting first. */
export async function allApprovals(uat: Uat) {
  const { api } = uat.ctx;
  return [...(await api.approvals.list({ view: "open", limit: 500 })), ...(await api.approvals.list({ view: "closed", limit: 500 }))];
}

/** The account's October bill (the newest invoice dated in October). */
export async function octoberBill(uat: Uat, accountId: string) {
  const bill = (await uat.ctx.api.billing.documents.list({ accountId, kind: "invoice", limit: 50 })).find((d) => d.issuedOn.startsWith("2026-10"));
  if (!bill) throw new Error("BWP UAT data: an account has no October bill");
  return bill;
}

export async function seedBilling(uat: Uat): Promise<void> {
  const { ctx, picks, sheet } = uat;
  const { api } = ctx;

  const notes = [
    { number: picks.billing.creditPending, kind: "credit_note", amount: 25_000n, reasonCode: "LEAK_ALLOWANCE", note: "Leak after the meter, repaired", issue: false },
    { number: picks.billing.creditIssued, kind: "credit_note", amount: 15_000n, reasonCode: "BILLING_ERROR", note: "Billed one unit too many", issue: true },
    { number: picks.billing.debitIssued, kind: "debit_note", amount: 10_000n, reasonCode: "OTHER", note: "Meter box replaced at the customer's cost", issue: true },
    // Left for U-023 alone, so deciding them takes nothing from another scenario.
    { number: picks.tester.approveNote, kind: "credit_note", amount: 12_000n, reasonCode: "LEAK_ALLOWANCE", note: "Leak confirmed by the crew", issue: false },
    { number: picks.tester.rejectNote, kind: "credit_note", amount: 13_000n, reasonCode: "OTHER", note: "The customer asks for a discount", issue: false },
  ] as const;
  const issued: string[] = [];
  const pending = new Map<string, string>();
  for (const n of notes) {
    const account = await uat.account(n.number);
    const bill = await octoberBill(uat, account.id);
    const title = `${n.kind === "credit_note" ? "Credit" : "Debit"} note for account ${account.number}`;
    const find = async () => (await allApprovals(uat)).find((a) => a.title === title);
    const existing = (await api.billing.documents.list({ accountId: account.id, kind: n.kind, limit: 5 }))[0];
    let request = existing ? undefined : await find();
    if (!existing && !request) {
      await (await ctx.as("muthoni")).billing.adjustments.request({ id: scenarioId(`note:${n.number}`), accountId: account.id, kind: n.kind, amount: n.amount, reasonCode: n.reasonCode, note: n.note, relatedDocumentId: bill.id });
      request = await find();
    }
    if (!n.issue) {
      pending.set(n.number, `credit note of ${fromMinor(n.amount)} on account ${account.number} (bill ${bill.number})`);
      continue;
    }
    if (existing) {
      issued.push(`${existing.number} on account ${account.number}`);
      continue;
    }
    if (request?.status === "pending") await (await ctx.as("gathoni")).approvals.approve({ id: request.id, note: "Agreed" });
    const types = await api.tariffs.invoiceTypes.list();
    const type = types.find((t) => t.code === "adjustment") ?? types.find((t) => t.code === "usage")!;
    const muthoni = await ctx.as("muthoni");
    const input = { approvalId: request!.id, accountId: account.id, invoiceTypeId: type.id, relatedDocumentId: bill.id, lines: [{ description: n.note, amount: n.amount }], note: n.note };
    const posted = n.kind === "credit_note" ? await muthoni.billing.creditNotes.issue(input) : await muthoni.billing.debitNotes.issue(input);
    await ctx.drain();
    issued.push(`${posted.document.number} on account ${account.number} (bill ${bill.number})`);
  }

  const revenue = await uat.account(picks.billing.revenueCase);
  if (!(await api.billing.cases.list({ accountId: revenue.id })).length) {
    await (await ctx.as("muthoni")).billing.cases.open({
      id: scenarioId("revenue-case"),
      kind: "illegal_consumption",
      accountId: revenue.id,
      servicePointId: revenue.servicePointId,
      title: "Water running at a disconnected connection",
      detail: "The meter has moved since the disconnection.",
      data: { assessedUnits: 12 },
    });
  }

  const sample = await octoberBill(uat, (await uat.account(picks.billing.testerInvoice)).id);
  const waiting = pending.get(picks.billing.creditPending)!;
  sheet.add("U-023", "mumbi@bwp.test or gathoni", `Approve the ${pending.get(picks.tester.approveNote)}; reject the ${pending.get(picks.tester.rejectNote)}. Both requested by muthoni. Leave the other waiting approvals for U-024, U-503, U-511, U-707 and U-708`);
  sheet.add("U-024", "muthoni", `Open Approvals as muthoni and try to decide the credit note on account ${picks.billing.creditPending}, which she requested`);
  sheet.add("U-403", "muthoni", `Bill ${sample.number}, account ${picks.billing.testerInvoice}`);
  sheet.add("U-407", "muthoni then gathoni", `Request a credit note on account ${picks.billing.testerCreditNote}. Waiting (U-024): ${waiting}, requested by muthoni. Already issued: ${issued.join("; ")}`);
  sheet.add("U-408", "muthoni", `Bill ${sample.number}, account ${picks.billing.testerInvoice}`);
  sheet.add("U-409", "muthoni", `Re-bill ${sample.number}, account ${picks.billing.testerInvoice}`);
  sheet.add("U-410", "muthoni", `Statements with notes: ${issued.join("; ")}`);
  sheet.add("U-411", "muthoni", `Disconnected account ${picks.accounts.disconnected}`);
  sheet.add(["U-412", "U-413"], "gathoni", `Disconnect, then reconnect with a moved dial: account ${picks.billing.testerDisconnect}`);
  sheet.add("U-414", "muthoni", `Open case "Water running at a disconnected connection", account ${revenue.number}`);
  sheet.add("U-415", "mumbi", `August to October 2026 are closed: add a tariff version dated 15 October (refused), then record a reading dated 30 October for the account of bill ${sample.number}`);
}
