/// <reference types="vite/client" />
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { embed, embeddingModel } from "../src/search/embed";
import { splitRules } from "../src/search/passages";
import { BGE_M3, DIMENSIONS, EmbeddingError, TEST_EMBEDDER, checkVectors, testEmbed, testTokens, toPgVector } from "../src/search/vectors";

// Step 8, prompt 4: the embedding helper, the test embedder, and splitting a
// policy into one passage per rule. No network: vitest.config.ts sets
// EMBEDDER=test and turns remote bindings off.

const POLICIES = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });

function cosine(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));
}

describe("checkVectors: every vector has exactly 1,024 finite numbers", () => {
  const good = Array(DIMENSIONS).fill(0.1);

  it("passes one good vector per text", () => {
    expect(checkVectors([good, good], 2, BGE_M3)).toHaveLength(2);
  });

  it.each([
    ["no list at all", undefined, 1, /returned no list of vectors/],
    ["too few vectors", [good], 2, /returned 1 vector\(s\) for 2 text\(s\)/],
    ["a vector of 1,023 numbers", [good.slice(1)], 1, /vector of 1023 numbers for text 1; expected exactly 1024/],
    ["a vector of 1,536 numbers (another model)", [Array(1536).fill(0)], 1, /vector of 1536 numbers/],
    ["a NaN", [[...good.slice(1), Number.NaN]], 1, /isn't a finite number/],
    ["a string inside", [[...good.slice(1), "0.1"]], 1, /isn't a finite number/],
  ])("fails loudly on %s", (_label, vectors, count, message) => {
    expect(() => checkVectors(vectors, count, BGE_M3)).toThrow(EmbeddingError);
    expect(() => checkVectors(vectors, count, BGE_M3)).toThrow(message);
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("is deterministic and gives unit-length vectors of 1,024 numbers", () => {
    const [a, b] = [testEmbed(["Discounts above 10% need approval."]), testEmbed(["Discounts above 10% need approval."])];
    expect(a).toEqual(b);
    expect(a[0]).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...a[0]!)).toBeCloseTo(1, 10);
  });

  it("puts texts that share meaningful words closer than texts that don't", () => {
    const [question, discountRule, returnsRule] = testEmbed([
      "What is the biggest discount I can give?",
      "No discount may go above 15% of the list price.",
      "Unused items may be returned within 14 days.",
    ]);
    expect(cosine(question!, discountRule!)).toBeGreaterThan(cosine(question!, returnsRule!));
  });

  it("folds synonyms from its lexicon, and drops stop words", () => {
    expect(testTokens("Can I get my money back?")).toEqual(["return", "return"]);
    expect(testTokens("refund")).toEqual(testTokens("returned"));
  });

  it("gives a text with no meaningful words a fixed direction, not a zero vector", () => {
    expect(testEmbed(["the and of"])[0]![0]).toBe(1);
  });

  it("formats vectors the way pgvector reads them", () => {
    expect(toPgVector([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("embed() in the Worker", () => {
  const original = { EMBEDDER: env.EMBEDDER, AI: env.AI };
  afterEach(() => Object.assign(env, original));

  it("uses the test embedder in tests, and says so", async () => {
    expect(embeddingModel()).toBe(TEST_EMBEDDER);
    const result = await embed(["one", "two"]);
    expect(result.model).toBe(TEST_EMBEDDER);
    expect(result.vectors).toEqual(testEmbed(["one", "two"]));
  });

  it("refuses no texts, or more than 100 at once", async () => {
    await expect(embed([])).rejects.toThrow(/1 to 100 texts, not 0/);
    await expect(embed(Array(101).fill("x"))).rejects.toThrow(/1 to 100 texts, not 101/);
  });

  it("with the real model, fails loudly when Workers AI answers with the wrong shape", async () => {
    // A stand-in for the AI binding that answers like a 768-dimension model would.
    Object.assign(env, { EMBEDDER: undefined, AI: { run: async () => ({ shape: [1, 768], data: [Array(768).fill(0.1)] }) } });
    expect(embeddingModel()).toBe(BGE_M3);
    await expect(embed(["Can I give 12% off?"])).rejects.toThrow(/vector of 768 numbers for text 1; expected exactly 1024/);
  });

  it("with the real model, passes a good answer through and labels it bge-m3", async () => {
    let asked: unknown;
    Object.assign(env, {
      EMBEDDER: undefined,
      AI: { run: async (model: string, input: unknown) => ((asked = { model, input }), { shape: [1, 1024], data: [Array(1024).fill(0.03)] }) },
    });
    const result = await embed(["Can I give 12% off?"]);
    expect(asked).toEqual({ model: BGE_M3, input: { text: ["Can I give 12% off?"] } });
    expect(result).toMatchObject({ model: BGE_M3 });
    expect(result.vectors[0]).toHaveLength(1024);
  });
});

describe("splitRules: one passage per numbered rule, with its line", () => {
  it("keeps the heading as the title and each rule with the line it starts on", () => {
    const doc = splitRules("# Discount policy\n\n1. Up to 10% off.\n2. Above 10% needs approval.\n");
    expect(doc).toEqual({
      title: "Discount policy",
      passages: [
        { line: 3, content: "1. Up to 10% off." },
        { line: 4, content: "2. Above 10% needs approval." },
      ],
    });
  });

  it("joins a rule that runs over several lines, and ignores text that isn't a rule", () => {
    const doc = splitRules("# Returns\r\nIntroduction, not a rule.\r\n\r\n1) Unused items\r\n   within 14 days.\r\n\r\n2. Faulty items are replaced.");
    expect(doc.passages).toEqual([
      { line: 4, content: "1. Unused items within 14 days." },
      { line: 7, content: "2. Faulty items are replaced." },
    ]);
  });

  it("finds no passages in a document with no numbered rules", () => {
    expect(splitRules("# Notes\n\nJust some prose.").passages).toEqual([]);
  });
});

describe("the sample policies (policies/)", () => {
  it("has three documents of five rules for each of the two companies", () => {
    const counts = Object.fromEntries(Object.entries(POLICIES).map(([file, text]) => [file.replace("../policies/", ""), splitRules(text).passages.length]));
    expect(counts).toEqual({
      "company-a/credit-terms.md": 5,
      "company-a/discounts.md": 5,
      "company-a/returns.md": 5,
      "company-b/credit-terms.md": 5,
      "company-b/discounts.md": 5,
      "company-b/returns.md": 5,
    });
  });

  it("gives company B a lower discount limit than company A (8% against 15%)", () => {
    const rule = (set: string) => splitRules(POLICIES[`../policies/${set}/discounts.md`]!).passages.find((p) => p.line === 5)!.content;
    expect(rule("company-a")).toMatch(/maximum discount on any order is 15%/);
    expect(rule("company-b")).toMatch(/maximum discount on any order is 8%/);
  });
});
