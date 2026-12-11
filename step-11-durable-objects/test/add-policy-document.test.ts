import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { replaceDocument } from "../src/search/sql";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES } from "../src/tools/add-policy-document";
import { type TestCompany, callError, callOk, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { claimsOf } from "./oauth";
import { type TestDatabase, ownerClient } from "./owner-db";
import { loadPolicies } from "./policies";

// Step 8, prompt 6: add_policy_document. Admins only (re-checked against D1
// right before anything changes), one passage per rule, embedded through the
// AI binding (the test embedder here), replacing the previous version of the
// document in one transaction. Clear errors for members and for documents
// that are too large.

type Added = { document: string; title: string; version: number; replaced: boolean; passages: Array<{ line: number; text: string }>; model: string };
type Search = { abstained: boolean; passages: Array<{ document: string; title: string; line: number; text: string }> };

const DELIVERY = "# Delivery terms\n\n1. Orders above PKR 50,000 are delivered free within the city.\n2. Smaller orders pay a flat PKR 1,500 delivery charge.\n3. Deliveries leave the warehouse every weekday at 3 pm.\n";
const DELIVERY_V2 = "# Delivery terms\n\n1. Every order is delivered free, whatever its size.\n2. Deliveries leave the warehouse twice a day, at 10 am and 3 pm.\n";

let admin: TestCompany;

/** The company's stored passages for one document, read as the owner. */
async function storedPassages(company: TestCompany, documentId: string, database: TestDatabase = "shared") {
  const client = await ownerClient(database);
  try {
    const { rows } = await client.query<{ line: number; content: string; embedding_model: string; version: number; updated_by: string }>(
      `SELECT p.line, p.content, p.embedding_model, d.version, d.updated_by
         FROM policy_passages AS p JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
        WHERE p.org_id = $1 AND p.document_id = $2 ORDER BY p.line`,
      [company.orgId, documentId],
    );
    return rows;
  } finally {
    await client.end();
  }
}

/** A user whose own company has them as a plain member (demoted in D1, as an admin could do). */
async function memberCompany(): Promise<TestCompany> {
  const company = await userWithCompany(true);
  await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
    .bind(company.orgId, String(claimsOf(company.token).sub))
    .run();
  return company;
}

beforeAll(async () => {
  admin = await userWithCompany(true);
  await loadPolicies(admin, "company-a");
}, 60_000);

describe("add_policy_document, as an admin", () => {
  it("adds a new document: one passage per rule, with its line, which search_sales_policy can then cite", async () => {
    const { data, text } = await callOk<Added>("add_policy_document", { documentId: "delivery-terms", text: DELIVERY }, admin);
    expect(data).toEqual({
      document: "delivery-terms",
      title: "Delivery terms",
      version: 1,
      replaced: false,
      passages: [
        { line: 3, text: "1. Orders above PKR 50,000 are delivered free within the city." },
        { line: 4, text: "2. Smaller orders pay a flat PKR 1,500 delivery charge." },
        { line: 5, text: "3. Deliveries leave the warehouse every weekday at 3 pm." },
      ],
      model: TEST_EMBEDDER,
    });
    expect(text).toMatch(/^Added "Delivery terms" with 3 rule\(s\), lines 3, 4, 5\./);
    const stored = await storedPassages(admin, "delivery-terms");
    expect(stored.map((r) => [r.line, r.embedding_model, r.updated_by])).toEqual([
      [3, TEST_EMBEDDER, String(claimsOf(admin.token).sub)],
      [4, TEST_EMBEDDER, String(claimsOf(admin.token).sub)],
      [5, TEST_EMBEDDER, String(claimsOf(admin.token).sub)],
    ]);

    const search = await callOk<Search>("search_sales_policy", { question: "Is delivery free for orders above PKR 50,000?" }, admin);
    expect(search.data.passages[0]).toMatchObject({ document: "delivery-terms", title: "Delivery terms", line: 3 });
  });

  it("replaces the previous version: the old rules are gone, the version goes up, other documents are untouched", async () => {
    const discountsBefore = await storedPassages(admin, "discounts");
    const { data, text } = await callOk<Added>("add_policy_document", { documentId: "Delivery-Terms", title: "Delivery terms (2027)", text: DELIVERY_V2 }, admin);
    expect(data).toMatchObject({ document: "delivery-terms", title: "Delivery terms (2027)", version: 2, replaced: true });
    expect(text).toMatch(/^Replaced "Delivery terms \(2027\)" \(now version 2\) with 2 rule\(s\)/);
    const stored = await storedPassages(admin, "delivery-terms");
    expect(stored.map((r) => r.content)).toEqual(["1. Every order is delivered free, whatever its size.", "2. Deliveries leave the warehouse twice a day, at 10 am and 3 pm."]);
    expect(stored.every((r) => r.version === 2)).toBe(true);
    expect(await storedPassages(admin, "discounts")).toEqual(discountsBefore);

    const search = await callOk<Search>("search_sales_policy", { question: "Is delivery free for orders above PKR 50,000?" }, admin);
    expect(JSON.stringify(search.data)).not.toContain("PKR 50,000 are delivered");
  });

  it("stores an enterprise company's document in its own database, never the shared one", async () => {
    const enterprise = await userWithEnterpriseCompany(true);
    await callOk<Added>("add_policy_document", { documentId: "delivery-terms", text: DELIVERY }, enterprise);
    expect(await storedPassages(enterprise, "delivery-terms", "enterprise")).toHaveLength(3);
    expect(await storedPassages(enterprise, "delivery-terms", "shared")).toEqual([]);
  });

  it("only touches the caller's company: another company's document with the same ID stays as it was", async () => {
    const other = await userWithCompany(true);
    await loadPolicies(other, "company-b");
    const before = await storedPassages(other, "discounts");
    await callOk<Added>("add_policy_document", { documentId: "discounts", text: "# Discount policy\n\n1. No discounts at all.\n" }, admin);
    expect(await storedPassages(other, "discounts")).toEqual(before);
    expect((await storedPassages(admin, "discounts")).map((r) => r.content)).toEqual(["1. No discounts at all."]);
  });
});

describe("add_policy_document: the replace is one transaction", () => {
  it("if storing the new version fails halfway, the old version is still there, whole", async () => {
    const before = await storedPassages(admin, "returns");
    expect(before.length).toBe(5);
    // A vector of the wrong size makes the INSERT fail AFTER the upsert and the delete have run.
    const failed = await forTenant(
      admin,
      (query) =>
        replaceDocument(query, {
          documentId: "returns",
          title: "Returns policy",
          passages: [{ line: 3, content: "1. Nothing can be returned." }],
          vectors: ["[1,2,3]"],
          model: TEST_EMBEDDER,
          updatedBy: "test",
        }),
      { write: true },
    ).then(
      () => "stored",
      (error: { code?: string }) => error.code,
    );
    expect(failed).toBe("22000"); // pgvector: "expected 1024 dimensions, not 3"
    expect(await storedPassages(admin, "returns")).toEqual(before);
  });
});

describe("add_policy_document: refusals", () => {
  it("refuses a member with a 403, and stores nothing", async () => {
    const member = await memberCompany();
    const error = await callError("add_policy_document", { documentId: "delivery-terms", text: DELIVERY }, member);
    expect(error).toMatch(/^403 Forbidden: only admins of .+ can add or replace its sales policies, and this account is not an admin there\. Nothing was changed\./);
    expect(await storedPassages(member, "delivery-terms")).toEqual([]);
  });

  it("refuses an admin demoted after the token was issued, on the very next call", async () => {
    const demoted = await userWithCompany(true);
    await callOk<Added>("add_policy_document", { documentId: "delivery-terms", text: DELIVERY }, demoted);
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
      .bind(demoted.orgId, String(claimsOf(demoted.token).sub))
      .run();
    expect(await callError("add_policy_document", { documentId: "delivery-terms", text: DELIVERY_V2 }, demoted)).toMatch(/^403 Forbidden/);
    expect(await storedPassages(demoted, "delivery-terms")).toHaveLength(3);
  });

  it.each([
    ["more characters than the limit", `# Big\n\n1. ${"x".repeat(MAX_DOCUMENT_CHARACTERS)}`, /too large: 10,0\d\d characters, and the limit is 10,000\. Nothing was stored\. Split it/],
    ["more rules than the limit", `# Many\n\n${Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, /too large: 41 rules, and the limit is 40\. Nothing was stored/],
    ["one rule that is far too long", `# Long\n\n1. ${"y".repeat(1_200)}`, /rule on line 3 is 1,203 characters; one rule may have at most 1,000/],
    ["no numbered rules", "# Prose\n\nJust a paragraph about discounts.", /No numbered rules found/],
    ["no title and no heading", "1. A rule without a title.", /Give the document a title/],
  ])("refuses a document with %s, and stores nothing", async (_label, text, message) => {
    expect(await callError("add_policy_document", { documentId: "refused-doc", text }, admin)).toMatch(message);
    expect(await storedPassages(admin, "refused-doc")).toEqual([]);
  });

  it("refuses a document ID that isn't a short slug", async () => {
    expect(await callError("add_policy_document", { documentId: "../../etc", text: DELIVERY }, admin)).toMatch(/lower-case letters, digits and dashes/);
  });
});

describe("the vectors it stores are the test embedder's, so search compares like with like", () => {
  it("stores exactly testEmbed(rule) for each rule", async () => {
    await callOk<Added>("add_policy_document", { documentId: "vector-check", text: "# Check\n\n1. A single rule.\n" }, admin);
    const client = await ownerClient();
    try {
      const { rows } = await client.query<{ embedding: string }>("SELECT embedding::text FROM policy_passages WHERE org_id = $1 AND document_id = 'vector-check'", [
        admin.orgId,
      ]);
      const stored = JSON.parse(rows[0]!.embedding) as number[];
      const expected = testEmbed(["1. A single rule."])[0]!;
      expect(stored).toHaveLength(1024);
      expect(stored.map((n) => n.toFixed(5))).toEqual(expected.map((n) => n.toFixed(5)));
      expect(toPgVector(expected).startsWith("[")).toBe(true);
    } finally {
      await client.end();
    }
  });
});
