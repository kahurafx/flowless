import type { PaymentProvider } from "@flowless/db/schema/payments";
import { bankAdapter } from "./bank";
import { cardAdapter } from "./card";
import { mpesaAdapter } from "./mpesa";
import type { AnyAdapter } from "./types";

/** The adapters, one per provider (P-01). A new bank or processor is a new file here and a value in `PAYMENT_PROVIDERS`. */
export const adapters: Readonly<Record<PaymentProvider, AnyAdapter>> = {
  mpesa: mpesaAdapter,
  bank: bankAdapter,
  card: cardAdapter,
};

export const adapterFor = (provider: string): AnyAdapter | undefined => (Object.hasOwn(adapters, provider) ? adapters[provider as PaymentProvider] : undefined);

export type { CallbackRequest, ParsedCallback, ProviderAdapter, PushRequest, PushResult, StatusResult } from "./types";
export { getHttp, setHttp, type HttpClient, type HttpRequest, type HttpResponse } from "./http";
