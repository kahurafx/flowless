import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { trendPoints } from "@/lib/nrw-view";
import { TrendChart } from "./trend-chart";

const point = (to: string, nrwPercent: string | null, status: string) => ({ windowFrom: `${to.slice(0, 8)}01`, windowTo: to, nrwPercent, status });

describe("NRW trend chart", () => {
  const html = renderToStaticMarkup(
    <TrendChart
      locale="en"
      points={trendPoints([
        point("2025-05-31", "-3.0000", "negative"),
        point("2025-04-30", "14.2000", "low_coverage"),
        point("2025-03-31", null, "incomplete"),
        point("2025-02-28", "30.5000", "ok"),
        point("2025-01-31", "28.0000", "ok"),
      ])}
    />,
  );

  it("has an accessible name and a described summary", () => {
    expect(html).toContain('role="img"');
    expect(html).toContain("aria-label=");
    expect(html).toContain('aria-describedby="nrw-trend-summary"');
    expect(html).toContain('id="nrw-trend-summary"');
  });
  it("leaves a gap where a window has no figure, instead of joining through zero", () => {
    // Two points before the gap and two after it: two separate lines, none through the empty window.
    expect(html.match(/<polyline/g)).toHaveLength(2);
    expect(html).toContain("1 window has no figure");
  });
  it("tells the statuses apart by shape and never shows a precise percent for low coverage", () => {
    expect(html).toContain("<rect");
    expect(html).toContain("about 14%");
    expect(html).not.toContain("14.2%");
  });
});
