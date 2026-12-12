import { env } from "cloudflare:workers";
import { BGE_M3, EmbeddingError, type EmbeddingModel, MAX_BATCH, TEST_EMBEDDER, checkVectors, testEmbed } from "./vectors";

// The one place in the Worker that turns text into embeddings, and the only
// module that reads the AI binding (test/for-tenant-only.test.ts checks).
//
// Deployed and in `npm run dev`, it calls bge-m3 on Workers AI through the
// AI binding: no key in the code, billed per token. In the tests,
// vitest.config.ts sets EMBEDDER=test and turns remote bindings off, so the
// deterministic test embedder answers instead, with no network and no login.

declare global {
  namespace Cloudflare {
    interface Env {
      /** "test" in vitest.config.ts only: use the test embedder. Never set when deployed. */
      EMBEDDER?: string;
    }
  }
}

export type Embeddings = { model: EmbeddingModel; vectors: number[][] };

/** Which model this Worker embeds with. Search reads only vectors from this model. */
export function embeddingModel(): EmbeddingModel {
  return env.EMBEDDER === "test" ? TEST_EMBEDDER : BGE_M3;
}

/**
 * Embed `texts` (1 to 100 of them) with the Worker's model, and fail loudly
 * unless every text got exactly one vector of 1,024 finite numbers.
 */
export async function embed(texts: string[]): Promise<Embeddings> {
  if (texts.length === 0 || texts.length > MAX_BATCH) throw new EmbeddingError(`embed() takes 1 to ${MAX_BATCH} texts, not ${texts.length}.`);
  const model = embeddingModel();
  if (model === TEST_EMBEDDER) return { model, vectors: checkVectors(testEmbed(texts), texts.length, model) };

  const result: unknown = await env.AI.run(BGE_M3, { text: texts });
  // bge-m3 answers { shape: [n, 1024], data: number[][] }.
  const data = typeof result === "object" && result !== null && "data" in result ? result.data : undefined;
  return { model, vectors: checkVectors(data, texts.length, model) };
}
