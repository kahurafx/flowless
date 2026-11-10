/*
 * The HTTP layer adapters use for outbound calls (NF-23): injectable so tests never touch the
 * network. The default has a timeout on every call; retries with backoff are for reads only
 * (a token, a status query), never for a push, which would risk charging twice.
 */
export interface HttpRequest {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  timeoutMs?: number;
  /** Extra attempts after a network error or a 5xx, with backoff. Only for calls that are safe to repeat. */
  retries?: number;
}

export interface HttpResponse {
  status: number;
  /** Parsed JSON, or undefined when the body was not JSON. */
  json: unknown;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

export const fetchHttp: HttpClient = async (request) => {
  const attempts = 1 + (request.retries ?? 0);
  let last: unknown;
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (i - 1)));
    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers: { ...(request.body === undefined ? {} : { "content-type": "application/json" }), ...request.headers },
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
      });
      if (response.status >= 500 && i < attempts - 1) continue;
      const text = await response.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      return { status: response.status, json };
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`Provider request failed: ${last instanceof Error ? last.message : String(last)}`);
};

let current: HttpClient = fetchHttp;
export const getHttp = (): HttpClient => current;
/** Tests replace the client; call with no argument to restore the real one. */
export function setHttp(client: HttpClient = fetchHttp): void {
  current = client;
}
