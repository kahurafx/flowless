/** The tRPC error code of a thrown error (web code cannot import @trpc/server), or null. */
export function errorCode(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") return (error as { code: string }).code;
  return null;
}

export type ErrorKind = "rate_limited" | "unavailable" | "unauthorized" | "not_found" | "conflict" | "invalid" | "other";

/** Sorts an error into what the customer should be told. The server's own wording is kept only for `invalid`/`other`. */
export function errorKind(error: unknown): ErrorKind {
  switch (errorCode(error)) {
    case "TOO_MANY_REQUESTS":
      return "rate_limited";
    case "PRECONDITION_FAILED":
      return "unavailable";
    case "UNAUTHORIZED":
      return "unauthorized";
    case "NOT_FOUND":
      return "not_found";
    case "CONFLICT":
      return "conflict";
    case "BAD_REQUEST":
      return "invalid";
    default:
      return "other";
  }
}
