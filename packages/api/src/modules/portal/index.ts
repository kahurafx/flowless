import type { KernelRegistrar } from "../../kernel/registrar";
import { portalUploadSubject } from "./files";
import { notifyReadingOutcome } from "./readings";
import { complaintsSetting, readingDisputeSetting, securitySetting } from "./settings";

/*
 * The Portal module's published interface (NF-30): what `root.ts`, the kernel registries and the web app
 * use. Other modules never import Portal; the portal reaches other modules only through their `index.ts`
 * (Accounts' customer-scoped reads today, Billing, Payments and Metering in the next steps).
 */
export { portalRouter } from "./router";
// Phase 9 P4: complaints. A dispute (Phase 10, D-04) links to a complaint by id; other modules read only the summary.
export { complaintSummary, linkComplaintCase, COMPLAINT_MOVES } from "./complaints";
export { OTP_TEMPLATE } from "./otp";
export { securitySetting, securitySettingSchema } from "./settings";
export { portalResolver, type PortalCustomer } from "./session";
export { newSessionToken, parseSessionToken } from "./secrets";

/** The portal's sign-in setting; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(securitySetting);
  kernel.setting(readingDisputeSetting);
  kernel.setting(complaintsSetting);
  kernel.fileSubject(portalUploadSubject);
  kernel.consumer(notifyReadingOutcome);
}
