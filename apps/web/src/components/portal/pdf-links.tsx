import { portalPdfEnabled, portalPath } from "@/data/portal/session";
import type { Lang } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { PdfLinks } from "./ui";

/** Preview and download of a portal PDF route; nothing when the utility has switched customer PDFs off (K-10). Use inside Suspense. */
export async function PortalPdfLinks({ orgCode, path, lang }: { orgCode: string; path: string; lang: Lang }) {
  if (!(await portalPdfEnabled(orgCode))) return null;
  return <PdfLinks href={portalPath(orgCode, path)} preview={t(lang, "pdf.preview")} download={t(lang, "pdf.download")} />;
}
