// The thresholds: the lowest similarity accepted as an answer, per model.
// Below it, search_sales_policy abstains and find_products finds nothing.
//
// They are MEASURED, never guessed (book lesson 19.15), with the question set
// in evals/retrieval.json:
//   - bge-m3:  npm run eval:retrieval (the real model), see NOTES.md;
//   - the test embedder: test/retrieval-eval.test.ts (CI).
// Each model has its own scale, so each has its own numbers: a test-embedder
// similarity and a bge-m3 similarity can't be compared. No imports, so the
// eval script in Node reads the same numbers the Worker uses.

export type Thresholds = {
  /** search_sales_policy: below this, abstain. */
  policy: number;
  /** find_products: below this, a product isn't a match. */
  product: number;
};

export const THRESHOLDS: Record<string, Thresholds> = {
  // Set from the question set: see NOTES.md, "The threshold".
  // Measured 2026-12-10 (NOTES.md): off-topic questions reached 0.508, the
  // answers 0.498 (one) and 0.549 up; products: off-topic 0.568, answers 0.578 up.
  "@cf/baai/bge-m3": { policy: 0.53, product: 0.575 },
  // The test embedder shares words, not meaning, so its scale is lower.
  "test-lexicon-v1": { policy: 0.2, product: 0.2 },
};

export function thresholdsFor(model: string): Thresholds {
  const thresholds = THRESHOLDS[model];
  if (!thresholds) throw new Error(`No threshold is set for the embedding model ${model}.`);
  return thresholds;
}
