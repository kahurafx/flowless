"use client";

import { useActionState, useEffect, useState } from "react";
import { Button, FormAlert, SelectField, TextField } from "@/components/portal/ui";
import type { Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { payAction } from "./actions";
import { PAY_START } from "./pay-state";

export function PayForm({ orgCode, lang, accounts, currency, phone, initialAccount }: { orgCode: string; lang: Lang; accounts: { id: string; number: string }[]; currency: string; phone: string; initialAccount: string }) {
  const [state, action, pending] = useActionState(payAction, PAY_START);
  // One key per attempt: minted after mount (a random value cannot be server-rendered), kept across retries, replaced only when the server says it was spent.
  const [key, setKey] = useState("");
  useEffect(() => setKey(crypto.randomUUID()), []);
  useEffect(() => {
    if (state.newKey) setKey(crypto.randomUUID());
  }, [state]);

  return (
    <form action={action} className="flex flex-col gap-4" noValidate>
      <input type="hidden" name="orgCode" value={orgCode} />
      <input type="hidden" name="currency" value={currency} />
      <input type="hidden" name="idempotencyKey" value={key} />
      <FormAlert>{state.error}</FormAlert>
      {accounts.length === 1 ? (
        <>
          <input type="hidden" name="account" value={accounts[0]!.id} />
          <p className="text-base">
            <span className="text-muted-foreground">{t(lang, "pay.account")}: </span>
            <span className="font-medium">{accounts[0]!.number}</span>
          </p>
        </>
      ) : (
        <SelectField id="account" name="account" label={t(lang, "pay.account")} error={state.fields.account} defaultValue={state.values.account || initialAccount} required>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.number}
            </option>
          ))}
        </SelectField>
      )}
      <TextField id="amount" name="amount" label={t(lang, "pay.amount")} hint={t(lang, "pay.amountHint")} error={state.fields.amount} inputMode="decimal" autoComplete="off" required defaultValue={state.values.amount} />
      <TextField
        id="phone"
        name="phone"
        type="tel"
        label={t(lang, "pay.phone")}
        optionalText={t(lang, "app.optional")}
        hint={t(lang, "pay.phoneHint", { phone })}
        error={state.fields.phone}
        inputMode="tel"
        autoComplete="tel"
        defaultValue={state.values.phone}
      />
      <Button type="submit" disabled={pending}>
        {pending ? t(lang, "pay.sending") : t(lang, "pay.submit")}
      </Button>
    </form>
  );
}
