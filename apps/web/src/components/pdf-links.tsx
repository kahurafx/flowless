import { DownloadIcon, FileTextIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { downloadHref } from "@/lib/pdf-href";

/** Preview (a new tab) and download of a PDF route. Plain links: `next/link` would prefetch and create the file unasked. */
export function PdfLinks({ href, size = "default" }: { href: string; size?: "default" | "sm" }) {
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
