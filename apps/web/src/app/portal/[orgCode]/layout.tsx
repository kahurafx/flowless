import { Suspense } from "react";
import { PortalShell } from "@/components/portal/shell";

export default function PortalLayout({ children, params }: LayoutProps<"/portal/[orgCode]">) {
  return (
    // The language cookie and the branding are request-time reads, so the shell streams behind a fallback.
    <Suspense fallback={<p className="p-6 text-base" role="status">…</p>}>
      <PortalShell params={params}>{children}</PortalShell>
    </Suspense>
  );
}
