import { beforeAll, describe, expect, it } from "vitest";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors";
import { thresholdsFor } from "../src/search/thresholds";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { callTool } from "./mcp";
import { embedProducts, loadPolicies } from "./policies";

// Step 8, prompt 5: search_sales_policy and find_products, and the test the
// prompt asks for: one company's search never returns another company's
// passage. Embeddings come from the deterministic test embedder.
//
//   X  shared tier, company-a's policies (discounts up to 15%), products embedded
//   Y  shared tier, company-b's policies (discounts up to 8%), products embedded
//   Z  enterprise tier (its own database), company-b's policies
//   E  shared tier, seeded, but no policies and no embeddings

type Passage = { document: string; title: string; line: number; text: string; similarity: number };
type Search = { abstained: boolean; passages: Passage[]; best_similarity: number | null; threshold: number; model: string; message: string };
type Products = { matches: Array<{ name: string; category: string; list_price: number; description: string | null; similarity: number }>; message: string };

const THRESHOLD = thresholdsFor(TEST_EMBEDDER);
const MAX_DISCOUNT = "What is the biggest discount I can give a customer?";
const OFF_TOPIC = "What time does the warehouse open on Fridays?";
const SEAL_A_JOINT = "something to seal a leaking pipe joint";

let x: TestCompany, y: TestCompany, z: TestCompany, e: TestCompany;

/** Plant a passage for `company` whose text is exactly `question`: for that question it would rank first, at similarity 1. */
async function plantPassage(company: TestCompany, marker: string, question: string, model: string = TEST_EMBEDDER): Promise<void> {
  const content = `1. ${marker} ${question}`;
  await inOwnerTransaction(async (client) => {
    await client.query(
      "INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'test_setup') ON CONFLICT DO NOTHING",
      [company.orgId, marker.toLowerCase(), marker],
    );
    await client.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, $2, 3, $3, $4::vector, $5)",
      [company.orgId, marker.toLowerCase(), content, toPgVector(testEmbed([question])[0]!), model],
    );
  }, company.tier === "enterprise" ? "enterprise" : "shared");
}

beforeAll(async () => {
  [x, y, z, e] = await Promise.all([userWithCompany(true), userWithCompany(true), userWithEnterpriseCompany(true), userWithCompany(true)]);
  await Promise.all([loadPolicies(x, "company-a"), loadPolicies(y, "company-b"), loadPolicies(z, "company-b"), embedProducts(x), embedProducts(y)]);
}, 120_000);

describe("search_sales_policy", () => {
  it("answers in the company's own rule, with document, title, line and similarity", async () => {
    const { data, text } = await callOk<Search>("search_sales_policy", { question: MAX_DISCOUNT }, x);
    expect(data.abstained).toBe(false);
    expect(data.model).toBe(TEST_EMBEDDER);
    expect(data.passages.length).toBeGreaterThan(0);
    expect(data.passages.length).toBeLessThanOrEqual(3);
    // The limit rule: Discount policy, line 5, "The maximum discount on any order is 15% ...".
    expect(data.passages[0]).toMatchObject({ document: "discounts", title: "Discount policy", line: 5 });
    expect(data.passages[0]!.text).toMatch(/15% of the list price/);
    // Closest first, every one at or above the threshold.
    const similarities = data.passages.map((p) => p.similarity);
    expect(similarities).toEqual([...similarities].sort((a, b) => b - a));
    expect(Math.min(...similarities)).toBeGreaterThanOrEqual(THRESHOLD.policy);
    expect(text).toMatch(/cite each one you use as '<title>, line <line>'/);
    expect(text).toContain("Discount policy, line 5");
  });

  it("gives each company its own rule for the same question (15% for X, 8% for Y and for enterprise Z)", async () => {
    const ask = (company: TestCompany) => callOk<Search>("search_sales_policy", { question: MAX_DISCOUNT }, company);
    const [asX, asY, asZ] = await Promise.all([ask(x), ask(y), ask(z)]);
    // Each company's own limit rule is among its top three (Discount policy, line 5).
    const limitRule = (search: { data: Search }) => search.data.passages.find((p) => p.document === "discounts" && p.line === 5)?.text;
    expect(limitRule(asX)).toMatch(/maximum discount on any order is 15%/);
    expect(limitRule(asY)).toMatch(/maximum discount on any order is 8%/);
    expect(limitRule(asZ)).toMatch(/maximum discount on any order is 8%/);
    expect(JSON.stringify(asX.data)).not.toMatch(/8% of the list price/);
    expect(JSON.stringify(asY.data)).not.toMatch(/15% of the list price/);
  });

  it("abstains on a question the policies don't cover: no passages, abstained true, and a message to say so", async () => {
    const { data, text } = await callOk<Search>("search_sales_policy", { question: OFF_TOPIC }, x);
    expect(data).toMatchObject({ abstained: true, passages: [], threshold: THRESHOLD.policy });
    expect(data.best_similarity).not.toBeNull();
    expect(data.best_similarity!).toBeLessThan(THRESHOLD.policy);
    expect(data.message).toMatch(/don't cover this question/);
    expect(data.message).toMatch(/don't answer from general knowledge/);
    expect(text).toMatch(/^Abstained: /);
  });

  it("abstains, saying no policies are loaded, for a company that has none", async () => {
    const { data } = await callOk<Search>("search_sales_policy", { question: MAX_DISCOUNT }, e);
    expect(data).toMatchObject({ abstained: true, passages: [], best_similarity: null });
    expect(data.message).toMatch(/no sales policies loaded yet/);
  });

  it("never compares vectors from another model, even one that would match perfectly", async () => {
    const question = "Who signs off on a credit note for a broken pump?";
    await plantPassage(x, "OTHER-MODEL", question, "@cf/some/other-model");
    const { data } = await callOk<Search>("search_sales_policy", { question }, x);
    expect(JSON.stringify(data)).not.toContain("OTHER-MODEL");
  });

  it("refuses an empty or a too-long question with a clear error", async () => {
    expect(await callError("search_sales_policy", { question: "  " }, x)).toMatch(/at least 3 characters/);
    expect(await callError("search_sales_policy", { question: "x".repeat(501) }, x)).toMatch(/under 500 characters/);
  });
});

describe("tenant isolation: one company's search never returns another company's passage", () => {
  // The strongest probe: plant, in another company, a passage that IS the
  // question (similarity 1, so it would rank first for anyone who could see
  // it), then ask that question as X.
  const QUESTION = "Can a customer pay half now and half on delivery?";

  beforeAll(async () => {
    await Promise.all([plantPassage(y, "Y-ONLY", QUESTION), plantPassage(z, "Z-ONLY", QUESTION)]);
  });

  it("the planted passages really would rank first for their own companies (so the probe means something)", async () => {
    const ask = (company: TestCompany) => callOk<Search>("search_sales_policy", { question: QUESTION }, company);
    const [asY, asZ] = await Promise.all([ask(y), ask(z)]);
    expect(asY.data.passages[0]).toMatchObject({ document: "y-only", similarity: 1 });
    expect(asZ.data.passages[0]).toMatchObject({ document: "z-only", similarity: 1 });
  });

  it("X, in the same shared database as Y, gets none of Y's passages, and nothing from enterprise Z's database", async () => {
    const { data } = await callOk<Search>("search_sales_policy", { question: QUESTION }, x);
    const text = JSON.stringify(data);
    expect(text).not.toContain("Y-ONLY");
    expect(text).not.toContain("Z-ONLY");
    // Every passage X got is one of X's own documents.
    expect(data.passages.every((p) => ["discounts", "returns", "credit-terms", "other-model"].includes(p.document))).toBe(true);
  });

  it("company or user IDs smuggled into the arguments change nothing", async () => {
    const plain = await callTool("search_sales_policy", { question: QUESTION }, { token: x.token });
    const smuggled = await callTool(
      "search_sales_policy",
      { question: QUESTION, orgId: y.orgId, org_id: y.orgId, tenantId: z.orgId, companyId: y.orgId, userId: "y-user" },
      { token: x.token },
    );
    expect(JSON.stringify(smuggled.result)).toBe(JSON.stringify(plain.result));
    expect(JSON.stringify(smuggled.result)).not.toMatch(/Y-ONLY|Z-ONLY/);
  });

  it("questions that company-b's rules answer give X only X's own rules", async () => {
    const questions = [MAX_DISCOUNT, QUESTION, "Do we take back tinted paint?", "Is there a restocking fee?", "What do new accounts need before credit?"];
    for (const question of questions) {
      const { data } = await callOk<Search>("search_sales_policy", { question }, x);
      // company-b's wording never reaches X.
      expect(JSON.stringify(data)).not.toMatch(/regional head|restocking fee|tinted|bank guarantee|credit notes|Y-ONLY|Z-ONLY/);
    }
  });
});

describe("find_products", () => {
  it("finds a product by what it's for, though they share few words, with category and price", async () => {
    const { data, text } = await callOk<Products>("find_products", { description: SEAL_A_JOINT }, x);
    expect(data.matches[0]).toMatchObject({ name: "PTFE thread seal tape", category: "Plumbing", list_price: 120 });
    expect(data.matches.every((m) => m.similarity >= THRESHOLD.product)).toBe(true);
    expect(text).toContain("PTFE thread seal tape (Plumbing, PKR 120");
  });

  it("finds nothing (and says so) when the catalog has nothing for it", async () => {
    const { data } = await callOk<Products>("find_products", { description: "a birthday cake recipe" }, x);
    expect(data.matches).toEqual([]);
    expect(data.message).toMatch(/Nothing in your company's catalog matches/);
  });

  it("says products can't be searched yet for a company whose descriptions aren't embedded", async () => {
    const { data } = await callOk<Products>("find_products", { description: SEAL_A_JOINT }, e);
    expect(data.matches).toEqual([]);
    expect(data.message).toMatch(/can't be searched by meaning yet/);
  });

  it("never returns another company's product, even one described exactly as asked", async () => {
    await inOwnerTransaction(async (client) => {
      await client.query(
        `UPDATE products AS p SET name = 'Y-ONLY sealant', description = $2, description_embedding = $3::vector, description_model = $4
          WHERE p.org_id = $1 AND p.name = 'Claw hammer 16oz'`,
        [y.orgId, SEAL_A_JOINT, toPgVector(testEmbed([SEAL_A_JOINT])[0]!), TEST_EMBEDDER],
      );
    });
    const asY = await callOk<Products>("find_products", { description: SEAL_A_JOINT }, y);
    expect(asY.data.matches[0]).toMatchObject({ name: "Y-ONLY sealant", similarity: 1 });
    const asX = await callOk<Products>("find_products", { description: SEAL_A_JOINT, limit: 10 }, x);
    expect(JSON.stringify(asX.data)).not.toContain("Y-ONLY");
  });
});
