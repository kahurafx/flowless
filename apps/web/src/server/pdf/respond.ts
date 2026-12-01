import { errorCode } from "@/lib/portal/errors";
import { renderPdf, type PdfModel } from "./render";

/* What every PDF route answers with: the document, or a short plain-text refusal. Never an error's detail. */

const PRIVATE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

/** A filename from a document number: ASCII letters, digits, `.`, `_` and `-` only. */
export function safeFilename(name: string): string {
  const stem = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 100)
    .replace(/^[-.]+|[-.]+$/g, "");
  return `${stem || "document"}.pdf`;
}

/** Opens in the browser; with `?download=1` it is saved instead. */
export async function pdfResponse(request: Request, model: PdfModel, filename: string): Promise<Response> {
  const bytes = await renderPdf(model);
  const disposition = new URL(request.url).searchParams.get("download") === "1" ? "attachment" : "inline";
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...PRIVATE,
      "Content-Type": "application/pdf",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${disposition}; filename="${safeFilename(filename)}"`,
    },
  });
}

export const refuse = (status: number, message: string): Response => new Response(message, { status, headers: { ...PRIVATE, "Content-Type": "text/plain; charset=utf-8" } });

export const notFoundResponse = () => refuse(404, "Not found");

const REFUSALS: Record<string, [number, string]> = {
  BAD_REQUEST: [400, "That request is not valid"],
  UNAUTHORIZED: [401, "Sign in first"],
  FORBIDDEN: [403, "You do not have access to this"],
  NOT_FOUND: [404, "Not found"],
  PRECONDITION_FAILED: [503, "This is not available right now"],
  TOO_MANY_REQUESTS: [429, "Too many requests. Try again later."],
};

/** The answer to a thrown error: the procedure's refusal, or a logged 500. */
export function errorResponse(error: unknown): Response {
  const known = REFUSALS[errorCode(error) ?? ""];
  if (known) return refuse(...known);
  console.error("Could not create a PDF", error);
  return refuse(500, "The PDF could not be created. Try again.");
}
