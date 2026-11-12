import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FormAlert, SelectField, StatusPill, TextAreaField, TextField } from "./ui";

/*
 * Accessibility structure of the portal's form primitives, checked on rendered markup (no DOM library is
 * installed, so axe cannot run here; see apps/web/CLAUDE.md for the manual pass). These are the WCAG rules
 * that are decidable from markup: a label tied to its control (1.3.1, 3.3.2), errors tied by aria-describedby
 * and aria-invalid (3.3.1), announced alerts (4.1.3), no status by colour alone (1.4.1).
 */

const ids = (html: string, attr: string) => [...html.matchAll(new RegExp(`${attr}="([^"]*)"`, "g"))].flatMap((m) => m[1]!.split(" "));

describe("form fields", () => {
  it("tie the label to the control with for and id", () => {
    const html = renderToStaticMarkup(<TextField id="phone" name="phone" label="Phone number" />);
    expect(html).toContain('<label for="phone"');
    expect(html).toContain('id="phone"');
  });

  it("associate hint and error, and mark the control invalid", () => {
    const html = renderToStaticMarkup(<TextField id="amount" name="amount" label="Amount" hint="For example 1250" error="Enter an amount" />);
    expect(html).toContain('aria-invalid="true"');
    for (const id of ids(html, "aria-describedby")) expect(html).toContain(`id="${id}"`);
    expect(ids(html, "aria-describedby")).toEqual(["amount-hint", "amount-error"]);
  });

  it("do not claim an error when there is none", () => {
    const html = renderToStaticMarkup(<TextField id="a" name="a" label="A" />);
    expect(html).not.toContain("aria-invalid");
    expect(html).not.toContain("aria-describedby");
  });

  it("apply the same rules to selects and text areas", () => {
    const select = renderToStaticMarkup(
      <SelectField id="s" name="s" label="Account" error="Choose one">
        <option value="">-</option>
      </SelectField>,
    );
    const area = renderToStaticMarkup(<TextAreaField id="t" name="t" label="Describe" error="Required" />);
    for (const html of [select, area]) {
      expect(html).toContain('aria-invalid="true"');
      expect(html).toContain("-error");
    }
  });

  it("keep a 44px minimum height on controls", () => {
    expect(renderToStaticMarkup(<TextField id="x" name="x" label="X" />)).toContain("min-h-11");
  });
});

describe("messages and status", () => {
  it("announces errors", () => {
    expect(renderToStaticMarkup(<FormAlert>Too many attempts</FormAlert>)).toContain('role="alert"');
    expect(renderToStaticMarkup(<FormAlert tone="success">Sent</FormAlert>)).toContain('role="status"');
  });
  it("renders nothing for an empty message", () => {
    expect(renderToStaticMarkup(<FormAlert>{null}</FormAlert>)).toBe("");
  });
  it("never tells a status by colour alone: an icon (hidden from readers) and words", () => {
    const html = renderToStaticMarkup(<StatusPill tone="bad">Overdue</StatusPill>);
    expect(html).toContain("<svg");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("Overdue");
  });
});
