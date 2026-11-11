import type { SmsProvider } from "@flowless/shared-types";
import { africasTalkingAdapter } from "./africastalking";
import { fakeAdapter } from "./fake";
import type { AnyAdapter } from "./types";

/** The SMS adapters, one per provider (N-02). A new provider is a new file here and a value in `SMS_PROVIDERS`. */
export const adapters: Readonly<Record<SmsProvider, AnyAdapter>> = {
  africastalking: africasTalkingAdapter,
  fake: fakeAdapter,
};

export const adapterFor = (provider: string): AnyAdapter | undefined => (Object.hasOwn(adapters, provider) ? adapters[provider as SmsProvider] : undefined);

export type { CallbackRequest, ParsedReceipt, SendRequest, SendResult, SmsAdapter, StatusResult } from "./types";
export { getHttp, setHttp, type HttpClient } from "./http";
export { fakeSms } from "./fake";
