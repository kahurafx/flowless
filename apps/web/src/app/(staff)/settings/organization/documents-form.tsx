"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { saveDocuments } from "./actions";

/** The two PDF switches (K-10). Print from the browser is always there; these decide only the PDF buttons and routes. */
export function DocumentsForm(props: { staffPdf: boolean; portalPdf: boolean; latestVersion: number; portalLicensed: boolean }) {
  const [staffPdf, setStaffPdf] = useState(props.staffPdf);
  const [portalPdf, setPortalPdf] = useState(props.portalPdf);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const changed = staffPdf !== props.staffPdf || portalPdf !== props.portalPdf;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => setError((await saveDocuments({ staffPdf, portalPdf, expectedVersion: props.latestVersion })).error));
      }}
    >
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 size-4" checked={staffPdf} onChange={(e) => setStaffPdf(e.target.checked)} />
        <span>
          Staff can preview and download PDFs
          <span className="block text-xs text-muted-foreground">Receipts, bills and account statements, from the account and payment pages.</span>
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 size-4" checked={portalPdf} onChange={(e) => setPortalPdf(e.target.checked)} />
        <span>
          Customers can preview and download PDFs in the portal
          <span className="block text-xs text-muted-foreground">
            Off by default. The portal&apos;s Print buttons stay either way.{props.portalLicensed ? "" : " The customer portal is not licensed for this organization yet."}
          </span>
        </span>
      </label>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" disabled={!changed || pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
