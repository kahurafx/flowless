import { z } from "zod";
import { defineSetting } from "./config-store";

/**
 * Whether receipts, bills and statements may be previewed and downloaded as PDF (K-10, NF-32): one switch for staff, one for
 * customers in the portal. Kernel-owned, so the staff switch never depends on the portal being licensed. The browser's own
 * Print stays either way. Add fields with `.default()`.
 */
export const documentsSetting = defineSetting({
  key: "kernel.documents",
  module: "kernel",
  label: "PDF documents",
  description: "Whether staff and customers in the portal can preview and download receipts, bills and statements as PDF.",
  schema: z.object({ staffPdf: z.boolean().default(true), portalPdf: z.boolean().default(false) }),
  default: { staffPdf: true, portalPdf: false },
});
