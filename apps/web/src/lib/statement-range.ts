import { dateParam, oneParam } from "./portal/view";

/*
 * The dates of a statement (B-17) as typed into a query string: organization calendar dates (NF-33), compared as
 * dates and never moved across time zones. The staff pages and PDF and the portal's read them the same way.
 */

/** The account page's query parameters, which its statement PDF takes too. */
export const STAFF_STATEMENT_PARAMS = { from: "statementFrom", to: "statementTo" } as const;

export interface StatementRange {
  from?: string;
  to?: string;
  /** Why the dates cannot be used: one is not a real date, or the first is after the last. Show nothing then. */
  problem: "date" | "order" | null;
}

type Query = string | string[] | undefined;

export function statementRange(from: Query, to: Query): StatementRange {
  // A submitted form sends empty dates as empty strings: not given.
  const given = (value: Query) => value !== undefined && value !== "";
  const first = dateParam(from);
  const last = dateParam(to);
  if ((given(from) && !first) || (given(to) && !last)) return { problem: "date" };
  const range = { ...(first ? { from: first } : {}), ...(last ? { to: last } : {}) };
  return { ...range, problem: first && last && first > last ? "order" : null };
}

export const STATEMENT_RANGE_PROBLEM = {
  date: "Enter each date as a real calendar date.",
  order: "The start date must not be after the end date.",
} as const;

/** What a date input starts with: the one value typed, when it is a date. */
export const dateInputValue = (value: Query): string => dateParam(oneParam(value)) ?? "";

/** `?statementFrom=…&statementTo=…`, or nothing when neither date is set. */
export function staffStatementQuery({ from, to }: { from?: string | undefined; to?: string | undefined }): string {
  const query = new URLSearchParams({ ...(from ? { [STAFF_STATEMENT_PARAMS.from]: from } : {}), ...(to ? { [STAFF_STATEMENT_PARAMS.to]: to } : {}) }).toString();
  return query ? `?${query}` : "";
}
