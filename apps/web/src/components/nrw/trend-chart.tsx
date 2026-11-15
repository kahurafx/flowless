import { formatNrwPercent, statusLabel, trendBounds, trendSummary, type TrendPoint } from "@/lib/nrw-view";

/*
 * NRW as a percent of net input, one point per window, oldest to newest (R-01). Hand-drawn SVG on the theme's chart tokens, so it
 * follows light and dark. A window with no figure is a gap in the line (never 0). Status is carried by the marker shape as well as
 * colour: filled circle = complete, hollow circle = low coverage, square = negative. The history table beside it is the text
 * alternative; the chart has an accessible name and summary and is not itself focusable.
 */

const W = 640;
const H = 240;
const M = { top: 12, right: 16, bottom: 36, left: 44 };

export function TrendChart({ points, locale }: { points: readonly TrendPoint[]; locale: string }) {
  const { min, max } = trendBounds(points);
  const innerW = W - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const x = (i: number) => M.left + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => M.top + innerH - ((v - min) / (max - min)) * innerH;
  const ticks = Array.from({ length: 5 }, (_, i) => min + ((max - min) * i) / 4);
  const fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const date = new Intl.DateTimeFormat(locale, { month: "short", year: "2-digit", timeZone: "UTC" });
  const segments: { x: number; y: number }[][] = [];
  points.forEach((p, i) => {
    if (p.percent === null) {
      segments.push([]);
      return;
    }
    if (segments.length === 0) segments.push([]);
    segments[segments.length - 1]!.push({ x: x(i), y: y(p.percent) });
  });
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));
  return (
    <figure className="grid gap-2">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="NRW percent over time" aria-describedby="nrw-trend-summary" className="h-auto w-full max-w-3xl text-foreground">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={M.left} x2={W - M.right} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity={t === 0 ? 0.5 : 0.12} />
            <text x={M.left - 6} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="currentColor" fillOpacity={0.7}>
              {fmt.format(t)}%
            </text>
          </g>
        ))}
        {segments.map((s, i) =>
          s.length > 1 ? <polyline key={i} points={s.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke="var(--chart-1)" strokeWidth={2} strokeLinejoin="round" /> : null,
        )}
        {points.map((p, i) => {
          if (p.percent === null) return null;
          const cx = x(i);
          const cy = y(p.percent);
          const label = `${date.format(new Date(`${p.windowTo}T00:00:00Z`))}: ${formatNrwPercent(String(p.percent), p.status, locale)}, ${statusLabel(p.status).toLowerCase()}`;
          if (p.status === "negative") return <rect key={i} x={cx - 4.5} y={cy - 4.5} width={9} height={9} fill="var(--destructive)"><title>{label}</title></rect>;
          if (p.status === "low_coverage") return <circle key={i} cx={cx} cy={cy} r={4.5} fill="var(--card)" stroke="var(--chart-3)" strokeWidth={2}><title>{label}</title></circle>;
          return <circle key={i} cx={cx} cy={cy} r={4.5} fill="var(--chart-1)"><title>{label}</title></circle>;
        })}
        {points.map((p, i) =>
          i % labelEvery === 0 ? (
            <text key={i} x={x(i)} y={H - 12} textAnchor="middle" fontSize="11" fill="currentColor" fillOpacity={0.7}>
              {date.format(new Date(`${p.windowTo}T00:00:00Z`))}
            </text>
          ) : null,
        )}
      </svg>
      <figcaption id="nrw-trend-summary" className="text-sm text-muted-foreground">
        {trendSummary(points, locale)} Filled circle: complete. Hollow circle: low coverage. Square: negative. A gap means no figure for that window.
      </figcaption>
    </figure>
  );
}
