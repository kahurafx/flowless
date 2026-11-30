"use client";

import { FieldSelect } from "@/components/field-select";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { captureFields, humanize, isDial, isWholeNumber, rolloverKey, type CaptureSchema } from "@/lib/capture";

/** The completion data a kind asks for (W-03), drawn from the kind's JSON Schema. The server checks it again. */
export function CaptureForm({
  schema,
  value,
  onChange,
}: {
  schema: CaptureSchema;
  value: Record<string, string>;
  onChange: (value: Record<string, string>) => void;
}) {
  return (
    <fieldset className="grid gap-3">
      <legend className="text-sm font-medium">What was captured</legend>
      {captureFields(schema).map(([key, field]) => {
        const required = schema.required?.includes(key) ?? false;
        const id = `capture-${key}`;
        const long = (field.maxLength ?? 0) > 300 || /summary|done|materials|notes?/i.test(key);
        const set = (v: string) => onChange({ ...value, [key]: v });
        if (field.type === "boolean") {
          return (
            <div key={key} className="flex items-center gap-2">
              <Checkbox id={id} checked={value[key] === "true"} onCheckedChange={(v) => set(v === true ? "true" : "")} />
              <Label htmlFor={id}>{humanize(key)}</Label>
            </div>
          );
        }
        const unset = field.default === undefined ? "Not set" : `Default (${humanize(String(field.default)).toLowerCase()})`;
        return (
          <div key={key} className="grid gap-1.5">
            <Label htmlFor={id}>
              {humanize(key)}
              {required ? "" : " (optional)"}
            </Label>
            {field.enum ? (
              <FieldSelect
                id={id}
                value={value[key] ?? ""}
                onChange={set}
                options={field.enum.map((v) => ({ value: v, label: humanize(v) }))}
                placeholder={required ? "Choose one" : unset}
                none={required ? undefined : unset}
              />
            ) : long ? (
              <Textarea id={id} rows={3} value={value[key] ?? ""} onChange={(e) => set(e.target.value)} maxLength={field.maxLength} required={required} />
            ) : (
              // Digits are typed as text: a number input hands over "" for what it can't read, which would be dropped unsaid.
              <Input
                id={id}
                value={value[key] ?? ""}
                onChange={(e) => set(e.target.value)}
                maxLength={field.maxLength}
                required={required}
                inputMode={isWholeNumber(field) ? "numeric" : undefined}
              />
            )}
            {isDial(field) && (
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${id}-rollover`}
                  checked={value[rolloverKey(key)] === "true"}
                  onCheckedChange={(v) => onChange({ ...value, [rolloverKey(key)]: v === true ? "true" : "" })}
                />
                <Label htmlFor={`${id}-rollover`}>The dial went round past zero since the last reading</Label>
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
