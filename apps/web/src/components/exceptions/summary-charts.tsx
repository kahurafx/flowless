import type { AgeBucket } from "@flowless/shared-types";
import Link from "next/link";
import type { BucketCounts, Ranked, SummaryDay } from "@/lib/exceptions-summary";
import { queueHref } from "@/lib/exceptions-summary";

// Small, server-rendered charts for the exceptions summary (NF-42): every mark is a link to the
// filtered grid, every figure is also text (list or table), and nothing relies on colour alone.
// Colours are the age-* and chart-* tokens, which already switch with the theme.

const BUCKETS: { key: AgeBucket; label: string; bar: string; text: string }[] = [
  { key: "overdue", label: "Overdue", bar: "bg-age-overdue", text: "text-age-overdue" },
  { key: "ageing", label: "Ageing", bar: "bg-age-ageing", text: "text-age-ageing" },
  { key: "fresh", label: "Fresh", bar: "bg-age-fresh", text: "text-age-fresh" },
];

/** A big number that links to the grid. */
export function StatTile({ label, value, href, tone }: { label: string; value: number; href: string; tone?: string }) {
  return (
    <Link
      href={href}
      className="flex flex-col gap-1 rounded-xl border bg-card p-4 transition-[background-color,scale] duration-100 ease-out hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none active:scale-[0.98]"
    >
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className={`tabular text-3xl font-semibold tracking-tight ${tone ?? ""}`}>{value}</span>
    </Link>
  );
}

/** One stacked bar split fresh/ageing/overdue, with the same figures as a list underneath (the text alternative). */
export function AgeBar({ counts }: { counts: BucketCounts }) {
  const total = counts.fresh + counts.ageing + counts.overdue;
  if (total === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-3 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        {BUCKETS.filter((b) => counts[b.key] > 0).map((b) => (
          <Link
            key={b.key}
            href={queueHref({ age: b.key })}
            tabIndex={-1}
            title={`${b.label}: ${counts[b.key]}`}
            className={`${b.bar} min-w-1 first:rounded-l-full last:rounded-r-full`}
            style={{ flexGrow: counts[b.key] }}
          />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {BUCKETS.map((b) => (
          <li key={b.key}>
            <Link href={queueHref({ age: b.key })} className="inline-flex items-center gap-1.5 hover:underline">
              <span aria-hidden className={`size-2.5 rounded-sm ${b.bar}`} />
              <span className="text-muted-foreground">{b.label}</span>
              <span className="tabular font-medium">{counts[b.key]}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Ranked horizontal bars: label, bar, count, and the overdue share in words and in a darker overlay. */
export function RankedBars<K extends string | null>({
  rows,
  label,
  href,
  max = 8,
}: {
  rows: Ranked<K>[];
  label: (key: K) => string;
  href: (key: K) => string;
  max?: number;
}) {
  const top = rows.slice(0, max);
  const rest = rows.slice(max).reduce((n, r) => n + r.count, 0);
  const peak = Math.max(1, ...top.map((r) => r.count));
  return (
    <ul className="flex flex-col gap-1">
      {top.map((r) => (
        <li key={String(r.key)}>
          <Link href={href(r.key)} className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-md px-1 py-1 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none">
            <span className="truncate text-sm">{label(r.key)}</span>
            <span className="tabular text-sm font-medium">
              {r.count}
              {r.overdue > 0 && <span className="ml-2 text-xs font-normal text-age-overdue">{r.overdue} overdue</span>}
            </span>
            <span className="col-span-2 flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
              <span className="bg-chart-1" style={{ width: `${((r.count - r.overdue) / peak) * 100}%` }} />
              {r.overdue > 0 && <span className="ml-0.5 rounded-r-full bg-age-overdue" style={{ width: `${(r.overdue / peak) * 100}%` }} />}
            </span>
          </Link>
        </li>
      ))}
      {rest > 0 && <li className="px-1 text-xs text-muted-foreground">and {rest} more in smaller queues</li>}
    </ul>
  );
}

const W = 600;
const H = 150;
const PAD = { l: 28, r: 8, t: 8, b: 20 };

/** Raised vs resolved per day: two lines (solid and dashed, so colour is not the only cue), grid at three levels, a table underneath. */
export function TrendChart({ days, raised, resolved }: { days: SummaryDay[]; raised: number; resolved: number }) {
  const peak = Math.max(4, ...days.flatMap((d) => [d.raised, d.resolved]));
  const top = Math.ceil(peak / 2) * 2;
  const x = (i: number) => PAD.l + (i / Math.max(1, days.length - 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - v / top) * (H - PAD.t - PAD.b);
  const line = (pick: (d: SummaryDay) => number) => days.map((d, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(pick(d)).toFixed(1)}`).join(" ");
  const first = days[0]?.day;
  const last = days.at(-1)?.day;
  return (
    <figure className="flex flex-col gap-3">
      <figcaption className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-2">
          <svg width="24" height="8" aria-hidden><line x1="0" y1="4" x2="24" y2="4" className="stroke-chart-1" strokeWidth="2" strokeLinecap="round" /></svg>
          Raised <span className="tabular font-medium">{raised}</span>
        </span>
        <span className="inline-flex items-center gap-2">
          <svg width="24" height="8" aria-hidden><line x1="0" y1="4" x2="24" y2="4" className="stroke-chart-4" strokeWidth="2" strokeLinecap="round" strokeDasharray="5 4" /></svg>
          Resolved <span className="tabular font-medium">{resolved}</span>
        </span>
        <span className="text-muted-foreground">last {days.length} days</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Exceptions raised and resolved per day over the last ${days.length} days: ${raised} raised, ${resolved} resolved. A table follows.`} className="h-auto w-full overflow-visible">
        {[0, top / 2, top].map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} className="stroke-border" strokeWidth="1" />
            <text x={PAD.l - 6} y={y(v) + 4} textAnchor="end" className="fill-muted-foreground text-[10px]" style={{ fontVariantNumeric: "tabular-nums" }}>{v}</text>
          </g>
        ))}
        <path d={line((d) => d.resolved)} fill="none" className="stroke-chart-4" strokeWidth="2" strokeDasharray="5 4" strokeLinecap="round" strokeLinejoin="round" />
        <path d={line((d) => d.raised)} fill="none" className="stroke-chart-1" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        {days.map((d, i) => (
          // A wide invisible target per day carries the hover tooltip.
          <rect key={d.day} x={x(i) - (W - PAD.l - PAD.r) / days.length / 2} y={PAD.t} width={(W - PAD.l - PAD.r) / days.length} height={H - PAD.t - PAD.b} fill="transparent">
            <title>{`${d.day}: ${d.raised} raised, ${d.resolved} resolved`}</title>
          </rect>
        ))}
        {first && <text x={PAD.l} y={H - 4} className="fill-muted-foreground text-[10px]">{first.slice(5)}</text>}
        {last && <text x={W - PAD.r} y={H - 4} textAnchor="end" className="fill-muted-foreground text-[10px]">{last.slice(5)}</text>}
      </svg>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show as a table</summary>
        <div className="mt-2 max-h-64 overflow-auto rounded-md border" tabIndex={0} role="region" aria-label="Raised and resolved per day">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Exceptions raised and resolved per day</caption>
            <thead className="sticky top-0 bg-card">
              <tr>
                <th scope="col" className="px-3 py-1.5 font-medium">Day</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Raised</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Resolved</th>
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((d) => (
                <tr key={d.day} className="border-t">
                  <th scope="row" className="px-3 py-1 font-normal">{d.day}</th>
                  <td className="tabular px-3 py-1 text-right">{d.raised}</td>
                  <td className="tabular px-3 py-1 text-right">{d.resolved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
