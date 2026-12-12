// Embeddings, the parts that need no Cloudflare binding: the model names, the
// check every vector must pass, pgvector's text format, and the deterministic
// test embedder. No imports, so the Worker (src/search/embed.ts) and the Node
// scripts (npm run embed, npm run eval:retrieval) share exactly this code.
//
// An embedding is a list of numbers a model computes for a piece of text.
// Texts that mean similar things get lists that point in similar directions,
// and cosine distance (pgvector's <=>) measures the angle between two of them.
// Two models' numbers mean different things, so a question must be embedded
// with the SAME model as the passages it is compared with. That is why every
// stored vector records its model and every search filters on it.

/** The real model: BAAI's bge-m3 on Workers AI. */
export const BGE_M3 = "@cf/baai/bge-m3";
/** The deterministic stand-in for tests and CI. Not a model: see testEmbed(). */
export const TEST_EMBEDDER = "test-lexicon-v1";
/** bge-m3 gives 1,024 numbers per text; the database column is vector(1024). */
export const DIMENSIONS = 1024;
/** Workers AI takes at most 100 texts per call for this model. */
export const MAX_BATCH = 100;

export type EmbeddingModel = typeof BGE_M3 | typeof TEST_EMBEDDER;

/** A model answered with something other than one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

/**
 * Fail loudly unless `vectors` is exactly one vector of 1,024 finite numbers
 * for each of the `count` texts. A wrong shape would otherwise surface much
 * later as a confusing database error, or worse, as a search that quietly
 * compares the wrong things.
 */
export function checkVectors(vectors: unknown, count: number, model: string): number[][] {
  if (!Array.isArray(vectors)) throw new EmbeddingError(`${model} returned no list of vectors.`);
  if (vectors.length !== count) throw new EmbeddingError(`${model} returned ${vectors.length} vector(s) for ${count} text(s).`);
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      const size = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(`${model} returned a vector of ${size} numbers for text ${i + 1}; expected exactly ${DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned a vector with a value that isn't a finite number, for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, "[0.1,0.2,...]", passed as a parameter and cast with ::vector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// ---------------------------------------------------------------------------
// The test embedder ("test-lexicon-v1").
//
// Unit tests and CI must not need the network or a Cloudflare login, and must
// give the same answer every run. So they use this stand-in: it keeps the
// meaningful words of a text, folds a few synonyms together (the "lexicon"),
// and hashes each word into one of the 1,024 positions. Texts that share
// words point in similar directions, which is enough to exercise every code
// path: ranking, the threshold, abstaining, isolation.
//
// It is NOT a language model: "money back" and "refund" only match because
// the lexicon says so. Its similarities are on a different scale from
// bge-m3's, so it has its own threshold (src/search/thresholds.ts), and the
// real numbers always come from bge-m3 (npm run eval:retrieval).
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  (
    "a an and any are as at be been by can could do does for from get gets has have he her his how i if in into is it its " +
    "me my of on or our she so than that the their them then there these they this to up us was we were what when which " +
    "who will with would you your just want wants about also all after before only per each one"
  ).split(" "),
);

/** Words that mean the same thing in these policies, folded onto one. */
const LEXICON: Record<string, string> = {
  // discounts
  off: "discount", reduction: "discount", cheaper: "discount", rebate: "discount", markdown: "discount",
  biggest: "maximum", largest: "maximum", most: "maximum", max: "maximum", highest: "maximum",
  approval: "approve", approved: "approve", permission: "approve", sign: "approve", authorise: "approve", authorize: "approve",
  // returns and refunds
  refund: "return", refunds: "return", returned: "return", back: "return", exchange: "return", money: "return",
  broken: "faulty", damaged: "faulty", defective: "faulty", faulty: "faulty", working: "faulty", works: "faulty",
  deducted: "fee", charge: "fee", charged: "fee", penalty: "fee", restocking: "fee",
  tinted: "colour", mixed: "colour", color: "colour",
  cut: "length", length: "length",
  // credit and payment
  pay: "payment", paid: "payment", paying: "payment", settle: "payment", unpaid: "payment", invoice: "payment",
  late: "overdue", overdue: "overdue",
  week: "day", weeks: "day", days: "day", month: "day", months: "day",
  new: "new", shop: "account", customer: "account", customers: "account", client: "account", account: "account",
  guarantee: "guarantee", security: "guarantee",
  advance: "upfront", upfront: "upfront", deposit: "upfront",
};

/** Lower-case words, stop words dropped, a crude plural strip, synonyms folded. */
export function testTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .split(" ")
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
    .map((word) => LEXICON[word] ?? word)
    .map((word) => (word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
}

/** FNV-1a: a small, fast, deterministic hash of a word. */
function fnv1a(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** The test embedder: one unit-length vector of 1,024 numbers per text, the same every time. */
export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vector = new Array<number>(DIMENSIONS).fill(0);
    const tokens = testTokens(text);
    for (const token of tokens) {
      const hash = fnv1a(token);
      vector[hash % DIMENSIONS]! += hash & 0x400 ? -1 : 1;
    }
    // No meaningful words at all: a fixed direction, so cosine is still defined.
    if (tokens.length === 0) vector[0] = 1;
    const length = Math.hypot(...vector) || 1;
    return vector.map((n) => n / length);
  });
}
