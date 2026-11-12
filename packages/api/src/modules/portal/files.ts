import { TRPCError } from "@trpc/server";
import { CUSTOMER_UPLOAD_KIND } from "../../kernel/customer-files";
import { defineFileSubject } from "../../kernel/file-subjects";

/**
 * Photos customers send from the portal (dial photos, complaint photos): the file subject `portal_upload`, whose subject id is the
 * customer's portal identity. Customers upload through `portal.uploads.*` (their own builder), never through the staff file
 * router; this subject lets staff who manage the portal or read readings LIST them, and nobody add or remove through `files.*`.
 */
export const portalUploadSubject = defineFileSubject({
  kind: CUSTOMER_UPLOAD_KIND,
  module: "portal",
  label: "Customer photos",
  limits: { photos: 200, documents: 0 },
  async authorize(ctx, _subjectId, mode) {
    if (mode !== "read") throw new TRPCError({ code: "FORBIDDEN", message: "Customer photos are added by the customer" });
    if (!ctx.permissions.has("portal:manage") && !ctx.permissions.has("readings:read")) throw new TRPCError({ code: "NOT_FOUND", message: "Record not found" });
    return { manage: false };
  },
});
