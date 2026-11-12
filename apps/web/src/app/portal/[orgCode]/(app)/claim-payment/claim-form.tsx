"use client";

import { useActionState } from "react";
import { Button, FormAlert, TextField } from "@/components/portal/ui";
import type { Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { claimPaymentAction, type ClaimPaymentState } from "./actions";

const START: ClaimPaymentState = { outcome: null, error: null, fields: {}, values: { transactionCode: "", accountNumber: "" } };

export function ClaimForm({ orgCode, lang, accountNumber }: { orgCode: string; lang: Lang; accountNumber: string }) {
  const [state, action, pending] = useActionState(claimPaymentAction, START);
  return (
    <form action={action} className="flex flex-col gap-4" noValidate>
      <input type="hidden" name="orgCode" value={orgCode} />
      <FormAlert>{state.error}</FormAlert>
      {state.outcome ? <FormAlert tone={state.outcome === "not_found" ? "info" : "success"}>{t(lang, `claimpay.${state.outcome}`)}</FormAlert> : null}
      <TextField id="transactionCode" name="transactionCode" label={t(lang, "claimpay.code")} hint={t(lang, "claimpay.codeHint")} error={state.fields.transactionCode} autoComplete="off" autoCapitalize="characters" spellCheck={false} required defaultValue={state.values.transactionCode} />
      <TextField id="accountNumber" name="accountNumber" label={t(lang, "claimpay.account")} error={state.fields.accountNumber} autoComplete="off" required defaultValue={state.values.accountNumber || accountNumber} />
      <Button type="submit" disabled={pending}>
        {t(lang, "claimpay.submit")}
      </Button>
    </form>
  );
}
