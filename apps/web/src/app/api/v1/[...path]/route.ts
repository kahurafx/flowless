import { handlePublicApi, rateLimiterFromEnv, type RateLimiter } from "@flowless/api";
import { getDb } from "@/server/db";

// The public API (K-11): authenticated by API key, no cookies, no session. All behaviour is in
// @flowless/api's handlePublicApi; this file only adapts Next's request and response.

// Created on first use; if Redis is not configured or down, hit() throws and the request fails closed (503).
const limiter: RateLimiter = { hit: (key, limit, now) => rateLimiterFromEnv().hit(key, limit, now) };

export async function GET(request: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const res = await handlePublicApi(
    {
      method: request.method,
      path,
      query: new URL(request.url).searchParams,
      authorization: request.headers.get("authorization"),
    },
    { db: getDb(), limiter },
  );
  return new Response(res.body, { status: res.status, headers: res.headers });
}

export async function POST() {
  return new Response(JSON.stringify({ error: { code: "method_not_allowed", message: "The API is read-only for now" } }), {
    status: 405,
    headers: { "Content-Type": "application/json", Allow: "GET" },
  });
}
