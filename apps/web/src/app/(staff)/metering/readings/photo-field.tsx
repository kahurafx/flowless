"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PHOTO_ACCEPT, staffPhotoProblem, withPhotoType } from "@/lib/photo-upload";

/** One meter photo from the computer or its camera. A file the service would refuse is said at once and not passed on. */
export function PhotoField({ id, label, onChange, describedBy, disabled }: { id: string; label: string; onChange: (file: File | null) => void; describedBy?: string; disabled?: boolean }) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="file"
        disabled={disabled}
        accept={`${PHOTO_ACCEPT},.heic,.heif`}
        aria-describedby={[problem ? `${id}-problem` : null, describedBy].filter(Boolean).join(" ") || undefined}
        aria-invalid={problem ? true : undefined}
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          const file = chosen ? withPhotoType(chosen) : null;
          const found = file ? staffPhotoProblem(file) : null;
          setProblem(found);
          if (found) e.target.value = "";
          onChange(found ? null : file);
        }}
      />
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}
