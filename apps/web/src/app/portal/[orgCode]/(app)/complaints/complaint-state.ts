export interface ComplaintState {
  error: string | null;
  fields: Partial<Record<"category" | "body", string>>;
  values: { category: string; account: string; body: string };
  newKey: boolean;
  /** For a follow-up note: true once it was added. */
  sent: boolean;
}

export const COMPLAINT_START: ComplaintState = { error: null, fields: {}, values: { category: "", account: "", body: "" }, newKey: false, sent: false };
