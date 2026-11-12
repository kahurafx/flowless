import type { Lang } from "@/lib/portal/format";
import { money } from "@/lib/portal/format";
import { t } from "@/lib/portal/i18n";
import { TableFrame } from "./states";

interface Line {
  position: number;
  description: string;
  units: string | null;
  rate: bigint | null;
  amount: bigint;
}

/** The lines of a bill as a real table (headers tied to cells); it scrolls inside its frame on a narrow screen. */
export function BillLines({ lang, currency, lines }: { lang: Lang; currency: string; lines: readonly Line[] }) {
  return (
    <TableFrame label={t(lang, "bills.lines")}>
      <table className="w-full text-left text-base">
        <caption className="sr-only">{t(lang, "bills.lines")}</caption>
        <thead>
          <tr className="border-b text-sm text-muted-foreground">
            <th scope="col" className="px-3 py-2 font-medium">
              {t(lang, "bills.line.description")}
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              {t(lang, "bills.line.units")}
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              {t(lang, "bills.line.rate")}
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              {t(lang, "bills.line.amount")}
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.position} className="border-b last:border-0">
              <th scope="row" className="px-3 py-2 font-normal">
                {line.description}
              </th>
              <td className="tabular px-3 py-2 text-right">{line.units ?? ""}</td>
              <td className="tabular px-3 py-2 text-right">{line.rate !== null ? money(line.rate, currency, lang) : ""}</td>
              <td className="tabular px-3 py-2 text-right font-medium">{money(line.amount, currency, lang)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableFrame>
  );
}
