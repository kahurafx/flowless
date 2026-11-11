import type { KernelRegistrar } from "../../kernel/registrar";
import { notificationRequestedConsumer } from "./consume";
import { deliverJob, processReceiptJob } from "./jobs";
import { deliverySetting, triggersSetting } from "./settings";
import { billReadyConsumer, readingRemindersJob, selfReadPromptConsumer } from "./triggers";

/*
 * The Communications module's published interface (NF-30): what `root.ts` and the kernel
 * registries use. Other modules reach Communications only through `notify()` in the kernel
 * and the events below; this module reads no other module's tables.
 */
export { communicationsRouter } from "./router";
export { messageFallbackQueued, messageStateChanged, optOutChanged, resendRequested } from "./events";

export { receiveCallback, type CallbackInput, type CallbackResponse } from "./callbacks";
export { sweepMessageDelivery } from "./jobs";
export { adapterFor, adapters, fakeSms, getHttp, setHttp, type HttpClient, type SmsAdapter } from "./providers";

/** The delivery consumer, the delivery and delivery-report jobs and their setting; called in `wiring.ts`. */
export function registerKernel(kernel: KernelRegistrar) {
  kernel.setting(deliverySetting);
  kernel.setting(triggersSetting);
  kernel.consumer(notificationRequestedConsumer);
  kernel.consumer(billReadyConsumer);
  kernel.consumer(selfReadPromptConsumer);
  kernel.job(deliverJob);
  kernel.job(processReceiptJob);
  kernel.job(readingRemindersJob);
}
