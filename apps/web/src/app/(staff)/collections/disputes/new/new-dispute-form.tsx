"use client";

import { money } from "@flowless/shared-types";
import { useState, useTransition } from "react";
import { FieldSelect } from "@/components/field-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { formatMoney } from "@flowless/shared-types";
import { openDisputeAction } from "../actions";

interface Doc {
  id: string;
  number: string;
  kind: string;
  total: bigint;
  issuedOn: string | null;
  periodFrom: string | null;
  periodTo: string | null;
}

/** Opens the case. The id is minted when the form is first shown and kept, so a retried submit replays instead of opening a second case. */
export function NewDisputeForm({
  account,
  documents,
  billingReadable,
  complaintId,
  disagreementId,
  currency,
  locale,
}: {
  account: { id: string; number: string; customerName: string };
  documents: Doc[];
  billingReadable: boolean;
  complaintId: string;
  disagreementId: string;
  currency: string;
  locale: string;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [billId, setBillId] = useState("");
  const [period, setPeriod] = useState("");
  const [summary, setSummary] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const bill = documents.find((d) => d.id === billId);

  return (
    <form
      className="grid gap-4 rounded-xl border bg-card p-4"
      aria-label="Open a dispute"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          // A successful open redirects to the case; only a refusal comes back here.
          const result = await openDisputeAction({ id, accountId: account.id, billDocumentId: billId, period, summary, complaintId, disagreementId });
          if (result?.error) setError(result.error);
        });
      }}
    >
      <p className="text-sm">
        Account <span className="font-medium">{account.number}</span> · {account.customerName}
      </p>
      <div className="grid gap-1.5">
        <Label htmlFor="bill">Bill in question</Label>
        {billingReadable ? (
          <FieldSelect
            id="bill"
            value={billId}
            onChange={setBillId}
            none="No particular bill (a period or the account)"
            placeholder="Choose a bill"
            options={documents.map((d) => ({ value: d.id, label: `${d.number} · ${d.kind === "debit_note" ? "debit note" : "invoice"} · ${formatMoney(money(d.total, currency), locale)}${d.issuedOn ? ` · ${d.issuedOn}` : ""}` }))}
          />
        ) : (
          <p className="text-sm text-muted-foreground">You cannot read bills, so the case can only name a period.</p>
        )}
        {billingReadable && documents.length === 0 && <p className="text-xs text-muted-foreground">This account has no invoices or debit notes to dispute yet.</p>}
      </div>
      {!bill && (
        <div className="grid gap-1.5">
          <Label htmlFor="period">Period (optional)</Label>
          <Input id="period" value={period} onChange={(e) => setPeriod(e.target.value)} placeholder="2026-03" className="w-40" inputMode="numeric" aria-describedby="period-hint" />
          <span id="period-hint" className="text-xs text-muted-foreground">
            Year and month, for a dispute about a month rather than one bill. One open case per account and bill or period.
          </span>
        </div>
      )}
      <div className="grid gap-1.5">
        <Label htmlFor="summary">What the customer disputes</Label>
        <Textarea id="summary" value={summary} onChange={(e) => setSummary(e.target.value)} rows={4} maxLength={2000} required />
      </div>
      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" disabled={pending || summary.trim().length === 0}>
          Open dispute
        </Button>
      </div>
    </form>
  );
}
