export interface SignInState {
  step: "phone" | "code";
  error: string | null;
  /** Field errors by input name. */
  fields: Partial<Record<"phone" | "code" | "claim", string>>;
  challengeId: string | null;
  /** The phone and (claim path) code to ask again with. Typed by the customer, so safe to echo. */
  phone: string;
  claimCode: string;
  /** When a new code may be asked for, epoch milliseconds. */
  resendAt: number | null;
  /** The notice after a code was sent. */
  notice: string | null;
}

export const START_STATE: SignInState = { step: "phone", error: null, fields: {}, challengeId: null, phone: "", claimCode: "", resendAt: null, notice: null };
