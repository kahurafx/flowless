"use client";

import { Button } from "./ui";

/** Opens the browser's print dialog (which can save a PDF); hidden on paper. */
export function PrintButton({ label }: { label: string }) {
  return (
    <Button type="button" variant="secondary" className="print:hidden" onClick={() => window.print()}>
      {label}
    </Button>
  );
}
