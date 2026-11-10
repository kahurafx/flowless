import type { PaymentProvider } from "@flowless/db/schema/payments";
import type { PaymentChannel } from "@flowless/shared-types";
import type { z } from "zod";
import type { IngestInput } from "../ingest";
import type { HttpClient } from "./http";

/*
 * One interface for every payment provider (P-01, NF-04). An adapter is pure apart from the
 * `HttpClient` it is handed: it verifies and reads a callback, normalizes it to the input of
 * `ingestPayment`, and (where the provider has it) starts a push and asks for a status. Which
 * organization's credentials it works with is the caller's business; the adapter only sees them.
 */

/** A callback as the route handler received it; header names are lower case. */
export interface CallbackRequest {
  kind: string;
  rawBody: string;
  headers: Readonly<Record<string, string>>;
  /** For signature freshness checks; tests pass a fixed time. */
  now: Date;
}

/** What a callback means once read. Money is already in integer minor units. */
export type ParsedCallback =
  | { type: "payment"; payment: IngestInput }
  /** A push the provider says did not complete (customer cancelled, timed out, insufficient funds). */
  | { type: "push_failed"; channel: PaymentChannel; providerReference: string; reason: string }
  | { type: "ignored"; reason: string };

export interface PushRequest {
  /** Integer minor units. */
  amount: bigint;
  currency: string;
  /** The payer's phone, 254 format. */
  phone: string;
  /** What the payer is paying (the account number); the only thing the payment is matched on. */
  accountReference: string;
  description: string;
  /** Where the provider should call back (built by the caller from the public URL and the organization's token). */
  callbackUrl: string;
  now: Date;
}

export interface PushResult {
  channel: PaymentChannel;
  /** The provider's reference for the push; the payment event is recorded under it. */
  providerReference: string;
  detail: Record<string, unknown>;
}

export type StatusResult = { state: "pending" } | { state: "succeeded" | "failed"; reason: string; detail: Record<string, unknown> };

export interface ProviderAdapter<Input extends object = object> {
  readonly provider: PaymentProvider;
  readonly label: string;
  readonly channels: readonly PaymentChannel[];
  /** What an administrator types in. The stored form adds the callback secret. */
  readonly credentialsSchema: z.ZodType<Input>;
  /** Callback kinds this provider posts to (the last URL segment). */
  readonly callbackKinds: readonly string[];
  /** Masked view of credentials, for display. Never includes more than the last characters of a secret. */
  mask(credentials: Input): Record<string, string>;
  /** A signature check on top of the secret in the URL. Return false to reject. */
  verify(credentials: Input, request: CallbackRequest): boolean;
  /** A stable id for the callback when the provider has one (a retry then stores once); else the caller hashes the body. */
  dedupeKey(request: CallbackRequest): string | null;
  parse(credentials: Input, request: CallbackRequest): ParsedCallback;
  /** The provider's expected acknowledgement. */
  acknowledge(kind: string, outcome: "accepted" | "rejected"): { status: number; body: unknown };
  /** M-Pesa validation: the account number the payer typed, when this is a validation request. */
  readValidation?(credentials: Input, request: CallbackRequest): { accountReference: string | null; enabled: boolean };
  initiatePush?(http: HttpClient, credentials: Input, request: PushRequest): Promise<PushResult>;
  queryStatus?(http: HttpClient, credentials: Input, providerReference: string, now: Date): Promise<StatusResult>;
}

export type AnyAdapter = ProviderAdapter<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
