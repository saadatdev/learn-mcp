import { beforeAll, describe, expect, it } from "vitest";
import questionSet from "../evals/retrieval.json";
import { TEST_EMBEDDER } from "../src/search/vectors";
import { type TestCompany, callOk, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { embedProducts, loadPolicies } from "./policies";

// The retrieval question set (evals/retrieval.json) in CI (step 8, prompt 7).
//
// The same twelve questions `npm run eval:retrieval` runs with bge-m3, here
// through the real search_sales_policy tool (embed, forTenant, row-level
// security, the tenant router, the threshold), with the deterministic test
// embedder, so CI needs no network and no Cloudflare login. Company A's
// policies go to a shared-tier company, company B's to an enterprise one.
//
// CI fails if found-in-the-top-three or correct abstentions drop below the
// baseline recorded for the test embedder. (The test embedder's numbers say
// the PIPELINE still works; the bge-m3 numbers in NOTES.md say how good the
// retrieval really is.)

type Expect = { document: string; line: number } | "abstain";
type Search = { abstained: boolean; passages: Array<{ document: string; line: number; similarity: number }>; best_similarity: number | null };
type Products = { matches: Array<{ name: string; similarity: number }> };

const baseline = questionSet.baseline[TEST_EMBEDDER];
let companies: Record<string, TestCompany>;

beforeAll(async () => {
  const [a, b] = await Promise.all([userWithCompany(true), userWithEnterpriseCompany(true)]);
  companies = { "company-a": a, "company-b": b };
  await Promise.all([loadPolicies(a, "company-a"), loadPolicies(b, "company-b"), embedProducts(a)]);
}, 120_000);

describe("retrieval question set, with the test embedder", () => {
  it(`finds at least ${baseline.found} of 10 answers in the top three and abstains on at least ${baseline.abstained} of 2 off-topic questions`, async () => {
    const results = [];
    for (const q of questionSet.questions) {
      const expect_ = q.expect as Expect;
      const { data } = await callOk<Search>("search_sales_policy", { question: q.question }, companies[q.company]!);
      const found = expect_ !== "abstain" && data.passages.some((p) => p.document === expect_.document && p.line === expect_.line);
      results.push({
        id: q.id,
        expected: expect_ === "abstain" ? "abstain" : `${expect_.document}:${expect_.line}`,
        got: data.abstained ? `abstained (best ${data.best_similarity})` : data.passages.map((p) => `${p.document}:${p.line} ${p.similarity}`).join(", "),
        ok: expect_ === "abstain" ? data.abstained : found,
        answerable: expect_ !== "abstain",
      });
    }
    const score = {
      found: results.filter((r) => r.answerable && r.ok).length,
      abstained: results.filter((r) => !r.answerable && r.ok).length,
    };
    // On failure, the whole table is in the message, so CI shows which question slipped.
    const table = results.map((r) => `${r.ok ? "ok  " : "MISS"} ${r.id} expected ${r.expected}, got ${r.got}`).join("\n");
    expect(score.found, table).toBeGreaterThanOrEqual(baseline.found);
    expect(score.abstained, table).toBeGreaterThanOrEqual(baseline.abstained);
  });

  it(`gets at least ${baseline.products} of 5 product requests right (the expected product first, or nothing for the off-topic one)`, async () => {
    const lines = [];
    let right = 0;
    for (const p of questionSet.products) {
      const { data } = await callOk<Products>("find_products", { description: p.request }, companies["company-a"]!);
      const top = data.matches[0]?.name ?? "none";
      if (top === p.expect) right++;
      lines.push(`${top === p.expect ? "ok  " : "MISS"} ${p.id}: expected ${p.expect}, got ${top}`);
    }
    // The test embedder only matches words, so "bright lighting" misses "light bulb": the
    // baseline records that honestly rather than bending the lexicon to the questions.
    expect(right, lines.join("\n")).toBeGreaterThanOrEqual(baseline.products);
  });

  it("has the shape the book asks for: twelve questions, six per company, five answerable and one off-topic each", () => {
    const perCompany = (company: string) => questionSet.questions.filter((q) => q.company === company);
    for (const company of ["company-a", "company-b"]) {
      expect(perCompany(company)).toHaveLength(6);
      expect(perCompany(company).filter((q) => q.expect === "abstain")).toHaveLength(1);
    }
  });
});
