import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";

/*
 * SSRF guard for webhook endpoints (K-11). In production mode an endpoint must be https, carry
 * no credentials, and neither name nor resolve to a private, loopback, link-local, CGNAT,
 * multicast or metadata address. The check runs when the URL is saved (a readable error) and
 * again at connection time inside the DNS lookup the socket uses, so a name that later
 * resolves somewhere private (DNS rebinding) is refused too. Redirects are never followed.
 * Outside production, private addresses and http are allowed so a developer can point at localhost.
 */

export const isProductionMode = () => process.env.NODE_ENV === "production";

function ipv4Parts(ip: string): number[] | null {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** True for any address a webhook must not reach. Unparseable input is treated as blocked. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return isBlockedAddress(mapped[1]!);
  if (isIP(ip) === 4) {
    const [a, b] = ipv4Parts(ip) ?? [0, 0];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b! >= 64 && b! <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a! >= 224
    );
  }
  if (isIP(ip) === 6) {
    return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith("ff") || ip.startsWith("64:ff9b") || ip.startsWith("2001:db8");
  }
  return true;
}

export type UrlProblem = string | null;

/** The reason a webhook URL is refused, or null. */
export function webhookUrlProblem(raw: string, { allowPrivate = !isProductionMode() }: { allowPrivate?: boolean } = {}): UrlProblem {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Enter a full URL such as https://example.com/webhooks";
  }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) return "The URL must start with https://";
  if (url.username || url.password) return "The URL must not contain a user name or password";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return "That host is not reachable from here";
    if (isIP(host) && isBlockedAddress(host)) return "That address is private and cannot receive webhooks";
  }
  return null;
}

export interface PostResult {
  statusCode: number;
}

/**
 * POSTs `body` and resolves with the status code; rejects on a network error, timeout or a
 * blocked address. Only the status is read; the response body is discarded.
 */
export function postWebhook(
  rawUrl: string,
  headers: Record<string, string>,
  body: string,
  { timeoutMs = 10_000, allowPrivate = !isProductionMode() }: { timeoutMs?: number; allowPrivate?: boolean } = {},
): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const problem = webhookUrlProblem(rawUrl, { allowPrivate });
    if (problem) return reject(new BlockedError(problem));
    const url = new URL(rawUrl);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const guardedLookup = (hostname: string, options: object, callback: (err: Error | null, address?: string | LookupAddress[], family?: number) => void) => {
      dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        const list = addresses as LookupAddress[];
        if (!allowPrivate && list.some((a) => isBlockedAddress(a.address))) return callback(new BlockedError("Host resolves to a private address"));
        const first = list[0];
        if (!first) return callback(new Error("Host did not resolve"));
        if ((options as { all?: boolean }).all) return callback(null, list);
        callback(null, first.address, first.family);
      });
    };
    const req = send(
      url,
      { method: "POST", headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) }, timeout: timeoutMs, lookup: guardedLookup as never },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0 }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end(body);
  });
}

export class BlockedError extends Error {}
