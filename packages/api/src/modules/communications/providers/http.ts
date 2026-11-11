/*
 * The HTTP layer SMS adapters use for outbound calls (NF-23): injectable so tests never touch
 * the network. A timeout on every call and no automatic retry: a send that is repeated blindly
 * could reach the customer twice, so retries belong to the delivery job, which counts them.
 */
export interface HttpRequest {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  /** Parsed JSON, or undefined when the body was not JSON. */
  json: unknown;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

export const fetchHttp: HttpClient = async (request) => {
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: { ...(request.body === undefined ? {} : { "content-type": "application/json" }), ...request.headers },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  } catch (error) {
    throw new Error(`Provider request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};

let current: HttpClient = fetchHttp;
export const getHttp = (): HttpClient => current;
/** Tests replace the client; call with no argument to restore the real one. */
export function setHttp(client: HttpClient = fetchHttp): void {
  current = client;
}
