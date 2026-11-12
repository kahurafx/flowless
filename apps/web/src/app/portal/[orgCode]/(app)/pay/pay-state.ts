export interface PayState {
  error: string | null;
  fields: Partial<Record<"account" | "amount" | "phone", string>>;
  /** Echoed so a refused form keeps what was typed. */
  values: { account: string; amount: string; phone: string };
  /** True when the idempotency key was spent on a different payment: the form must mint a new one. */
  newKey: boolean;
}

export const PAY_START: PayState = { error: null, fields: {}, values: { account: "", amount: "", phone: "" }, newKey: false };
