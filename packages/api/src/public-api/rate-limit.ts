import { Redis } from "ioredis";

/*
 * Per-key rate limit for the public API (K-11): a fixed one-minute window counted in Redis
 * (INCR, expiring with the window), so every web instance shares it. It FAILS CLOSED: when
 * Redis cannot be reached the handler answers 503 with Retry-After rather than serving
 * unmetered traffic. An in-memory limiter exists for tests and single-process development.
 */

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets; the Retry-After of a refusal. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  /** Counts one request for `key`. Throws when the store is unavailable (the caller fails closed). */
  hit(key: string, limit: number, now?: number): Promise<RateLimitResult>;
}

const WINDOW_SECONDS = 60;

function resultOf(count: number, limit: number, secondsLeft: number): RateLimitResult {
  return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), retryAfterSeconds: Math.max(1, secondsLeft) };
}

export function memoryRateLimiter(): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    async hit(key, limit, now = Date.now()) {
      const start = Math.floor(now / (WINDOW_SECONDS * 1000)) * WINDOW_SECONDS * 1000;
      const w = windows.get(key);
      const current = w && w.start === start ? w : { start, count: 0 };
      current.count += 1;
      windows.set(key, current);
      return resultOf(current.count, limit, Math.ceil((start + WINDOW_SECONDS * 1000 - now) / 1000));
    },
  };
}

export function redisRateLimiter(client: Pick<Redis, "multi">): RateLimiter {
  return {
    async hit(key, limit, now = Date.now()) {
      const window = Math.floor(now / (WINDOW_SECONDS * 1000));
      const redisKey = `flowless:rl:${key}:${window}`;
      const replies = await client.multi().incr(redisKey).expire(redisKey, WINDOW_SECONDS + 1, "NX").pttl(redisKey).exec();
      const count = Number(replies?.[0]?.[1]);
      if (!Number.isFinite(count)) throw new Error("Rate limiter got no reply");
      const left = Math.ceil(((window + 1) * WINDOW_SECONDS * 1000 - now) / 1000);
      return resultOf(count, limit, left);
    },
  };
}

const globalForRedis = globalThis as typeof globalThis & { flowlessRateLimiter?: RateLimiter };

/** One limiter per process, from REDIS_URL. Connection errors surface on `hit`, which fails closed. */
export function rateLimiterFromEnv(): RateLimiter {
  if (!globalForRedis.flowlessRateLimiter) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error("REDIS_URL is not set (see .env.example)");
    const client = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2000, lazyConnect: false });
    client.on("error", () => {}); // reported per request by hit()
    globalForRedis.flowlessRateLimiter = redisRateLimiter(client);
  }
  return globalForRedis.flowlessRateLimiter;
}
