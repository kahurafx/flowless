import { z } from "zod";

/** What a search matches: an account number prefix, part of a name, a phone in any spelling, or an id number prefix. Omitted, all of them. */
export const SEARCH_BY = ["account", "name", "phone", "id"] as const;

/** The input of `accounts.search` and `customers.search`. */
export const searchInput = z.object({
  q: z.string().trim().min(1).max(100),
  by: z.enum(SEARCH_BY).optional(),
  limit: z.number().int().min(1).max(100).default(25),
});
