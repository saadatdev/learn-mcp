import { BGE_M3, EmbeddingError, MAX_BATCH, checkVectors } from "../../src/search/vectors.ts";

// bge-m3 from your machine, through the Workers AI REST API (the Worker uses
// its AI binding instead; both run the same model, so their vectors compare).
//
// It needs two values from .env.neon (git-ignored):
//   CLOUDFLARE_ACCOUNT_ID   your account ID (not a secret, but it's yours)
//   WORKERS_AI_API_TOKEN    an API token with the "Workers AI: Read" permission
// The token is deliberately NOT called CLOUDFLARE_API_TOKEN: Wrangler reads a
// CLOUDFLARE_API_TOKEN it finds and would use it for deploys too. This one is
// only ever sent to the AI endpoint below, and never printed.

export class WorkersAiError extends Error {
  override name = "WorkersAiError";
}

function credentials(): { accountId: string; token: string } {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = process.env.WORKERS_AI_API_TOKEN?.trim();
  if (!accountId || !/^[0-9a-f]{32}$/.test(accountId)) {
    throw new WorkersAiError("CLOUDFLARE_ACCOUNT_ID is missing or isn't a 32-character account ID in .env.neon.");
  }
  if (!token) throw new WorkersAiError("WORKERS_AI_API_TOKEN is missing in .env.neon (a token with the Workers AI: Read permission).");
  return { accountId, token };
}

/** Embed any number of texts with bge-m3, 100 at a time, checking every vector. */
export async function embedWithWorkersAi(texts: string[]): Promise<number[][]> {
  const { accountId, token } = credentials();
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += MAX_BATCH) {
    const batch = texts.slice(start, start + MAX_BATCH);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${BGE_M3}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: Array<{ message?: string }> } | null;
    if (!response.ok || !body?.success) {
      // Cloudflare's error messages name the problem (bad token, no permission); they never echo the token.
      const why = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new WorkersAiError(`Workers AI refused the request: ${why}. Check WORKERS_AI_API_TOKEN (Workers AI: Read) and CLOUDFLARE_ACCOUNT_ID.`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length, BGE_M3));
  }
  if (vectors.length !== texts.length) throw new EmbeddingError(`Got ${vectors.length} vectors for ${texts.length} texts.`);
  return vectors;
}
