import { receiveSmsCallback } from "@flowless/api";
import { getDb } from "@/server/db";

// SMS delivery reports (N-02, NF-20): authenticate, store the raw body, queue a job, answer.
// No message changes here; the worker applies the report. No tRPC and no session: the secret in the URL
// and the provider's signature are the authentication.
export const maxDuration = 10;

export async function POST(request: Request, { params }: { params: Promise<{ provider: string; token: string; kind: string }> }) {
  const { provider, token, kind } = await params;
  const rawBody = await request.text();
  if (rawBody.length > 256_000) return Response.json({ error: "too large" }, { status: 413 });
  const result = await receiveSmsCallback(getDb(), { provider, token, kind, rawBody, headers: Object.fromEntries(request.headers) });
  return Response.json(result.body, { status: result.status });
}
