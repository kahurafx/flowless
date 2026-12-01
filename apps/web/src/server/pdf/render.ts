import PDFDocument from "pdfkit";

/*
 * The one PDF renderer (P-10, B-17, U-01): plain, already formatted text in, PDF bytes out. It knows
 * nothing about money, dates or languages. Text is wrapped and placed line by line, so a long name, a
 * long row or thousands of rows run onto new pages (the table header repeats) and nothing is cut off.
 *
 * The standard PDF fonts only hold the Windows-1252 characters. Anything else is changed to its plain
 * letter or to "?", and the document says so: pdfkit would otherwise print garbage without an error.
 */

export interface PdfParty {
  label: string;
  /** The first line is the name, in bold. Empty lines are left out. */
  lines: readonly string[];
}

export interface PdfColumn {
  header: string;
  /** Share of the page width; the shares of a table add up to 1. */
  width: number;
  align?: "right";
}

export interface PdfModel {
  title: string;
  /** A warning shown large under the title and on every page (a cancelled bill, a reversed payment). */
  mark?: string | undefined;
  parties: readonly PdfParty[];
  facts: readonly (readonly [string, string])[];
  table?: { columns: readonly PdfColumn[]; rows: readonly (readonly string[])[]; empty?: string } | undefined;
  totals?: readonly (readonly [string, string])[];
  notes?: readonly string[];
  pageLabel: (page: number, pages: number) => string;
  /** Printed when a character had to be changed. */
  replacedNote: string;
}

const CP1252 = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
const encodable = (c: string) => {
  const code = c.codePointAt(0)!;
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || CP1252.has(c);
};

/** Text the standard fonts can print. `replaced` is true when a character a reader would miss was changed. */
export function printable(text: string): { text: string; replaced: boolean } {
  let out = "";
  let replaced = false;
  for (const char of text.normalize("NFC")) {
    if (encodable(char) || char === "\n") out += char;
    // Spaces and signs that `Intl` puts into money and dates in some locales.
    else if (char === " " || char === " ") out += " ";
    else if (char === "−" || char === "‐" || char === "‑") out += "-";
    else if (/\s/.test(char)) out += " ";
    else if (/[\p{Cf}\p{Cc}]/u.test(char)) continue;
    else {
      replaced = true;
      const plain = char.normalize("NFKD").replace(/\p{M}/gu, "");
      out += plain && [...plain].every(encodable) ? plain : /^\p{M}$/u.test(char) ? "" : "?";
    }
  }
  return { text: out, replaced };
}

const MARGIN = 40;
const FOOTER = 24;
const GAP = 8;
const SIZE = 9;
const REGULAR = "Helvetica";
const BOLD = "Helvetica-Bold";
const INK = "#111111";
const MUTED = "#555555";
const WARNING = "#b00020";

interface Cell {
  x: number;
  width: number;
  text: string;
  font?: string;
  size?: number;
  color?: string;
  align?: "right" | undefined;
}

export function renderPdf(model: PdfModel, options: { compress?: boolean } = {}): Promise<Buffer> {
  let replaced = false;
  const clean = (value: string) => {
    const result = printable(value);
    replaced ||= result.replaced;
    return result.text;
  };
  const doc = new PDFDocument({ size: "A4", margin: MARGIN, bufferPages: true, compress: options.compress ?? true, info: { Title: clean(model.title) } });
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - FOOTER;
  let y = MARGIN;

  /** Breaks text into lines that fit, in the current font; a word wider than the column is split. */
  function wrap(text: string, max: number): string[] {
    const lines: string[] = [];
    for (const paragraph of text.split("\n")) {
      let line = "";
      for (const word of paragraph.split(" ").filter(Boolean)) {
        const joined = line ? `${line} ${word}` : word;
        if (doc.widthOfString(joined) <= max) {
          line = joined;
          continue;
        }
        if (line) lines.push(line);
        line = "";
        if (doc.widthOfString(word) <= max) line = word;
        else
          for (const char of word) {
            if (line && doc.widthOfString(line + char) > max) {
              lines.push(line);
              line = "";
            }
            line += char;
          }
      }
      lines.push(line);
    }
    return lines;
  }

  const draw = (text: string, x: number, max: number, align?: "right") => {
    if (text) doc.text(text, align === "right" ? x + max - doc.widthOfString(text) : x, y, { lineBreak: false });
  };

  /** Cells side by side, line by line; `onBreak` runs at the top of each new page the row needs. */
  function row(cells: readonly Cell[], onBreak?: () => void): void {
    const set = (c: Cell) => doc.font(c.font ?? REGULAR).fontSize(c.size ?? SIZE).fillColor(c.color ?? INK);
    const laid = cells.map((c) => {
      set(c);
      return { cell: c, lines: wrap(clean(c.text), c.width) };
    });
    const height = Math.max(...cells.map((c) => (c.size ?? SIZE) * 1.35));
    const count = Math.max(...laid.map((l) => l.lines.length));
    // A short row is not split across two pages.
    if (y + count * height > bottom() && count * height <= (bottom() - MARGIN) / 2) newPage(onBreak);
    for (let i = 0; i < count; i++) {
      if (y + height > bottom()) newPage(onBreak);
      for (const { cell, lines } of laid) {
        set(cell);
        draw(lines[i] ?? "", cell.x, cell.width, cell.align);
      }
      y += height;
    }
  }

  function newPage(onBreak?: () => void) {
    doc.addPage();
    y = MARGIN;
    onBreak?.();
  }

  const text = (value: string, style: Partial<Cell> = {}) => row([{ x: MARGIN, width, text: value, ...style }]);
  const rule = () => {
    doc.moveTo(MARGIN, y + 2).lineTo(MARGIN + width, y + 2).lineWidth(0.5).strokeColor("#999999").stroke();
    y += GAP;
  };

  text(model.title, { font: BOLD, size: 18 });
  if (model.mark) text(model.mark, { font: BOLD, size: 16, color: WARNING });
  y += GAP;

  for (const party of model.parties) {
    const lines = party.lines.filter((line) => line.trim() !== "");
    if (lines.length === 0) continue;
    text(party.label, { color: MUTED });
    lines.forEach((line, i) => text(line, i === 0 ? { font: BOLD, size: 11 } : {}));
    y += GAP;
  }

  const labelWidth = width * 0.3;
  for (const [label, value] of model.facts) {
    row([
      { x: MARGIN, width: labelWidth - GAP, text: label, color: MUTED },
      { x: MARGIN + labelWidth, width: width - labelWidth, text: value },
    ]);
  }

  const table = model.table;
  if (table) {
    y += GAP;
    let x = MARGIN;
    const columns = table.columns.map((c) => {
      const column = { x, width: c.width * width - GAP, align: c.align, header: c.header };
      x += c.width * width;
      return column;
    });
    const header = () => {
      row(columns.map((c) => ({ ...c, text: c.header, font: BOLD })));
      rule();
    };
    // Keep the header with at least one row.
    if (y + 60 > bottom()) newPage();
    header();
    for (const cells of table.rows) {
      row(
        columns.map((c, i) => ({ ...c, text: cells[i] ?? "" })),
        header,
      );
      y += 2;
    }
    if (table.rows.length === 0 && table.empty) text(table.empty, { color: MUTED });
    rule();
  }

  for (const [label, value] of model.totals ?? []) {
    row([
      { x: MARGIN, width: width * 0.65 - GAP, text: label, align: "right", font: BOLD, size: 11 },
      { x: MARGIN + width * 0.65, width: width * 0.35 - GAP, text: value, align: "right", font: BOLD, size: 11 },
    ]);
  }

  for (const note of model.notes ?? []) {
    y += GAP;
    text(note, { color: MUTED });
  }

  const mark = model.mark ? clean(model.mark) : "";
  // The footer text is checked before the note about changed characters is decided.
  clean(model.pageLabel(1, 1));
  if (replaced) {
    y += GAP;
    text(model.replacedNote, { color: MUTED });
  }

  const pages = doc.bufferedPageRange().count;
  for (let i = 0; i < pages; i++) {
    doc.switchToPage(i);
    // The footer sits inside the bottom margin, where pdfkit would otherwise start a new page.
    doc.page.margins.bottom = 0;
    y = doc.page.height - MARGIN - SIZE;
    doc.font(REGULAR).fontSize(8).fillColor(MUTED);
    draw(clean(model.pageLabel(i + 1, pages)), MARGIN, width, "right");
    if (mark) {
      doc.font(BOLD).fillColor(WARNING);
      draw(wrap(mark, width * 0.75)[0] ?? "", MARGIN, width);
    }
  }
  doc.end();
  return done;
}
