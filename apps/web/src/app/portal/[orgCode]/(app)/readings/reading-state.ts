export interface ReadingState {
  error: string | null;
  fields: Partial<Record<"meter" | "value" | "photo", string>>;
  values: { meter: string; value: string; note: string };
  /** Set once the reading was received. */
  sent: { reference: string | null; status: string; outsideWindow: boolean } | null;
  /** True when the id minted for this attempt was spent on other facts: the form mints a new one. */
  newKey: boolean;
}

export const READING_START: ReadingState = { error: null, fields: {}, values: { meter: "", value: "", note: "" }, sent: null, newKey: false };
