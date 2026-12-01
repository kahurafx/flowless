import { DownloadIcon, FileTextIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getSession } from "@/data/session";
import { downloadHref } from "@/lib/pdf-href";

/**
 * Preview (a new tab) and download of a PDF route; nothing when the organization has switched staff PDFs off (K-10, setting
 * `kernel.documents`). Plain links: `next/link` would prefetch and create the file unasked. Reads the session: use inside Suspense.
 */
export async function PdfLinks({ href, size = "default" }: { href: string; size?: "default" | "sm" }) {
  if (!(await getSession()).organization.settings.staffPdf) return null;
  return (
    <>
      <Button variant="outline" size={size} render={<a href={href} target="_blank" rel="noopener" />}>
        <FileTextIcon />
        Preview PDF
      </Button>
      <Button variant="outline" size={size} render={<a href={downloadHref(href)} />}>
        <DownloadIcon />
        Download PDF
      </Button>
    </>
  );
}
