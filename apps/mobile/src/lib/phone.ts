import { TRPCClientError } from "@trpc/client";

/** A stored number is international digits; the plus makes it read, and parse again, as such. */
export const shownPhone = (digits: string | null) => (digits ? `+${digits}` : "");

/** What the API said was wrong with the number, or that it couldn't be asked. An error with no `data` never reached it. */
export const phoneError = (err: unknown) =>
  err instanceof TRPCClientError && err.data ? err.message : "Couldn't reach the server. Check your connection and try again.";
