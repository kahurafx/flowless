import type { ReceiptOutcome, SmsProvider } from "@flowless/shared-types";
import type { z } from "zod";
import type { HttpClient } from "./http";

/*
 * One interface for every SMS provider (N-02, NF-04). An adapter is pure apart from the
 * `HttpClient` it is handed: it sends, reads a delivery-report callback, and where the provider
 * has it answers a status query. Which organization's credentials it works with is the
 * caller's business; the adapter only sees them.
 */

/** A callback as the route handler received it; header names are lower case. */
export interface CallbackRequest {
  kind: string;
  rawBody: string;
  headers: Readonly<Record<string, string>>;
  now: Date;
}

/** One delivery report, normalized. */
export interface ParsedReceipt {
  providerReference: string;
  outcome: ReceiptOutcome;
  detail: string;
  /** A stable id for this report so a provider retry is stored once. */
  dedupeKey: string;
  raw: unknown;
}

/** One inbound text (a customer replying), normalized. */
export interface ParsedInbound {
  from: string;
  text: string;
  dedupeKey: string;
}

export interface SendRequest {
  /** The recipient in international digits (254...). */
  to: string;
  body: string;
  messageId: string;
  now: Date;
}

export type SendResult =
  | {
      kind: "accepted";
      providerReference: string;
      /** What the provider charged, integer minor units, when it says; null when it does not. */
      cost: bigint | null;
      currency: string | null;
      detail: Record<string, unknown>;
    }
  /** The provider refused. `retryable` refusals (route down, provider balance) count as an attempt and try again; the rest fail the message. */
  | { kind: "rejected"; retryable: boolean; reason: string; detail: Record<string, unknown> };

export type StatusResult = { state: "pending" } | { state: "delivered" | "failed"; reason: string };

export interface SmsAdapter<Input extends object = object> {
  readonly provider: SmsProvider;
  readonly label: string;
  /** What an administrator types in. The stored form adds the callback secret. */
  readonly credentialsSchema: z.ZodType<Input>;
  /** Callback kinds this provider posts to (the last URL segment). */
  readonly callbackKinds: readonly string[];
  mask(credentials: Input): Record<string, string>;
  /** What one send is expected to cost, to check the wallet before sending (minor units). */
  estimate(credentials: Input): { amount: bigint; currency: string };
  /** A check on top of the secret in the URL (a signature, where the provider signs). Return false to reject. */
  verify(credentials: Input, request: CallbackRequest): boolean;
  parseReceipts(credentials: Input, request: CallbackRequest): ParsedReceipt[];
  /** Reads an inbound-message callback (kind "inbound"), for STOP-style opt-outs (N-07). */
  parseInbound?(credentials: Input, request: CallbackRequest): ParsedInbound[];
  acknowledge(outcome: "accepted" | "rejected"): { status: number; body: unknown };
  send(http: HttpClient, credentials: Input, request: SendRequest): Promise<SendResult>;
  /** The provider's own balance for this account, where it can be asked (N-05 reconciliation); null when it cannot say. */
  queryBalance?(http: HttpClient, credentials: Input, now: Date): Promise<{ amount: bigint; currency: string } | null>;
  queryStatus?(http: HttpClient, credentials: Input, providerReference: string, now: Date): Promise<StatusResult>;
}

export type AnyAdapter = SmsAdapter<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
