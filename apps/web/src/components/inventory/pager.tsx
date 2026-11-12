import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

/** Previous and next links for an offset-paged list; `params` carries the other filters. */
export function Pager({ path, params, page, hasMore }: { path: string; params: Record<string, string | undefined>; page: number; hasMore: boolean }) {
  if (page === 0 && !hasMore) return null;
  const href = (p: number) => {
    const q = new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v ? [[k, v]] : [])));
    if (p > 0) q.set("page", String(p));
    const s = q.toString();
    return s ? `${path}?${s}` : path;
  };
  return (
    <nav aria-label="Pages" className="mt-3 flex items-center justify-end gap-2">
      {page > 0 && (
        <Button variant="outline" render={<Link href={href(page - 1)} />}>
          <ArrowLeftIcon />
          Previous
        </Button>
      )}
      <span className="text-sm text-muted-foreground">Page {page + 1}</span>
      {hasMore && (
        <Button variant="outline" render={<Link href={href(page + 1)} />}>
          Next
          <ArrowRightIcon />
        </Button>
      )}
    </nav>
  );
}
