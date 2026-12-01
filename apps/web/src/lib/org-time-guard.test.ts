import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * Dates are the organization's (K-10). A server component renders in the server's zone and a client
 * component in the browser's, so any formatting that does not name a zone is wrong. This reads the
 * source, which also covers the wiring of screens that no test renders.
 */

const src = fileURLToPath(new URL("..", import.meta.url));
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ name: relative(src, join(src, f)), text: readFileSync(join(src, f), "utf8") }));

/** The text of a call starting at `from`, up to its closing parenthesis. */
function callAt(text: string, from: number): string {
  let depth = 0;
  for (let i = text.indexOf("(", from); i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(from, i + 1);
  }
  return text.slice(from);
}

const matches = (pattern: RegExp) => files.flatMap((f) => (pattern.test(f.text) ? [f.name] : []));

describe("organization time", () => {
  it("reads the source", () => {
    expect(files.length).toBeGreaterThan(100);
  });
  it("never formats a date in the server's or the browser's zone", () => {
    expect(matches(/toLocaleDateString|toLocaleTimeString|resolvedOptions\(\)\.timeZone/)).toEqual([]);
  });
  it("names the zone of every date formatter", () => {
    const unzoned = files.flatMap((f) => [...f.text.matchAll(/new Intl\.DateTimeFormat\(/g)].filter((m) => !callAt(f.text, m.index).includes("timeZone")).map(() => f.name));
    expect(unzoned).toEqual([]);
  });
  it("never shows a moment in a fixed UTC zone", () => {
    expect(matches(/formatWhen\([^\n]*["']UTC["']/)).toEqual([]);
  });
  it("never takes today from the UTC clock", () => {
    expect(matches(/new Date\(\)\.toISOString\(\)\.(slice|split|substring)/)).toEqual([]);
  });
  it("never ends a typed day on the UTC clock", () => {
    expect(matches(/23:59:59/)).toEqual([]);
  });
  it("never reads or fills a date-time input on the browser's clock", () => {
    expect(matches(/getTimezoneOffset|new Date\((dueAt|when)\)\.toISOString/)).toEqual([]);
  });
});
