/* A work kind's completion data as the web form holds it (text per field) and as the API takes it (W-03). */

interface CaptureField {
  type?: string;
  maxLength?: number;
}
/** The kind's capture as JSON Schema (`workOrders.kinds`). */
export interface CaptureSchema {
  properties?: Record<string, CaptureField>;
  required?: string[];
}

export const isNumeric = (field: CaptureField) => field.type === "number" || field.type === "integer";

/** Whether finishing with this result sends completion data: a `captureOnlyWhenDone` kind asks for none unless the work was done. */
export const asksForCapture = (kind: { captureOnlyWhenDone: boolean } | null, outcome: string) => !(kind?.captureOnlyWhenDone && outcome !== "done");

/**
 * The captured values as the kind's schema types them (numbers stay numbers, a ticked box is true), with empty optional
 * fields left out. An empty number is always left out, so the server says it is missing rather than reading it as 0.
 */
export function captureValue(schema: CaptureSchema, value: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).flatMap(([key, field]): [string, unknown][] => {
      const raw = (value[key] ?? "").trim();
      const required = schema.required?.includes(key) ?? false;
      if (field.type === "boolean") return raw === "true" || required ? [[key, raw === "true"]] : [];
      if (raw === "" && (!required || isNumeric(field))) return [];
      return [[key, isNumeric(field) ? Number(raw) : raw]];
    }),
  );
}
