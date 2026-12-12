import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/lib/seed";
import { QUESTION_NAMES } from "../src/sales/questions";
import { callTool, listTools } from "./mcp";
import { claimsOf, connect } from "./oauth";

// The three sales tools, called through /mcp as signed-in users of different
// companies. The test branch holds the demo company's data; these users'
// companies are seeded (or not) here and committed, which is fine because the
// test branch is wiped before every run.

type Row = Record<string, string | number | null>;
type Answer = { companyHasSalesData: boolean; columns: string[]; rows: Row[] };

async function inTransaction(work: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/** A newly signed-up user whose personal company has a copy of the demo data (or none). */
async function userWithCompany(seeded: boolean): Promise<{ token: string; orgId: string }> {
  const { accessToken } = await connect();
  const orgId = String(claimsOf(accessToken).org_id);
  if (seeded) await inTransaction(async (client) => void (await copyDemoCompany(client, orgId)));
  return { token: accessToken, orgId };
}

async function ask(token: string, args: Record<string, unknown>): Promise<Answer> {
  const reply = await callTool("answer_business_question", args, { token });
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result!.structuredContent as Answer;
}

let seeded: { token: string; orgId: string };
let other: { token: string; orgId: string };
let empty: { token: string; orgId: string };

beforeAll(async () => {
  [seeded, other, empty] = await Promise.all([userWithCompany(true), userWithCompany(true), userWithCompany(false)]);
  // The other company gets one huge order and one new product that only it has.
  await inTransaction(async (client) => {
    await client.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 9999, 'INV-9999', 1, '2026-11-30')`, [other.orgId]);
    await client.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9999, 1, 1000, 99999)`, [other.orgId]);
    await client.query(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, 1, 'Only in the other company', 10)`, [other.orgId]);
  });
}, 60_000);

describe("no SQL from the model", () => {
  it("gives the sales tools only enums and bounded numbers as input, never free text", async () => {
    const tools = (await listTools()).filter((t) => ["describe_schema", "answer_business_question", "compare_designs"].includes(t.name));
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[]; maximum?: number }>;
      for (const [name, schema] of Object.entries(properties)) {
        const safe = Array.isArray(schema.enum) || (schema.type === "integer" && typeof schema.maximum === "number");
        expect(safe, `${tool.name}.${name}`).toBe(true);
      }
    }
  });

  it("refuses a question that isn't one of the ten", async () => {
    const reply = await callTool("answer_business_question", { question: "SELECT * FROM customers" }, { token: seeded.token });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });

  it("refuses a row limit above 50", async () => {
    const reply = await callTool("answer_business_question", { question: "top_products", limit: 51 }, { token: seeded.token });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });

  it("ignores any company or SQL the model tries to pass in", async () => {
    const reply = await callTool(
      "answer_business_question",
      { question: "monthly_revenue", orgId: "org_demo", sql: "SELECT * FROM orders" },
      { token: empty.token },
    );
    const rows = (reply.result?.structuredContent as Answer | undefined)?.rows ?? [];
    expect(rows).toEqual([]);
  });
});

describe("answer_business_question", () => {
  it.each(QUESTION_NAMES)("answers %s for a company with sales", async (question) => {
    const answer = await ask(seeded.token, { question });
    expect(answer.companyHasSalesData).toBe(true);
    if (question !== "products_never_sold") expect(answer.rows.length).toBeGreaterThan(0);
  });

  it("adds up to the year's revenue, month by month", async () => {
    const { rows } = await ask(seeded.token, { question: "monthly_revenue" });
    expect(rows).toHaveLength(12);
    expect(rows.reduce((sum, row) => sum + Number(row.revenue), 0)).toBeCloseTo(4_120_050, 2);
  });

  it("returns as many ranked rows as asked for, highest first", async () => {
    const { rows } = await ask(seeded.token, { question: "top_products", limit: 3 });
    expect(rows).toHaveLength(3);
    expect(Number(rows[0]!.revenue)).toBeGreaterThanOrEqual(Number(rows[1]!.revenue));
    expect(rows[0]).toEqual({ product: expect.any(String), category: expect.any(String), units: expect.any(Number), revenue: expect.any(Number) });
  });

  it("reports the average order value over all 121 orders", async () => {
    const { rows } = await ask(seeded.token, { question: "average_order_value" });
    expect(rows).toEqual([{ orders: 121, revenue: 4_120_050, average_order_value: expect.closeTo(4_120_050 / 121, 2) }]);
  });
});

describe("company isolation", () => {
  it.each(QUESTION_NAMES)("shows a company with no sales nothing from other companies (%s)", async (question) => {
    const answer = await ask(empty.token, { question });
    expect(answer.companyHasSalesData).toBe(false);
    if (question === "average_order_value") expect(answer.rows).toEqual([{ orders: 0, revenue: 0, average_order_value: 0 }]);
    else expect(answer.rows).toEqual([]);
  });

  it("keeps one company's new order out of another company's biggest orders", async () => {
    const mine = await ask(seeded.token, { question: "biggest_orders", limit: 50 });
    const theirs = await ask(other.token, { question: "biggest_orders", limit: 1 });
    expect(theirs.rows[0]?.order_no).toBe("INV-9999");
    expect(mine.rows.map((row) => row.order_no)).not.toContain("INV-9999");
  });

  it("keeps one company's new product out of another company's catalog", async () => {
    expect((await ask(other.token, { question: "products_never_sold" })).rows.map((r) => r.product)).toEqual(["Only in the other company"]);
    expect((await ask(seeded.token, { question: "products_never_sold" })).rows).toEqual([]);
  });

  it("counts only the caller's rows in describe_schema", async () => {
    const counts = async (token: string) => {
      const reply = await callTool("describe_schema", { design: "both" }, { token });
      const { tables } = reply.result!.structuredContent as { tables: Array<{ name: string; companyRowCount: number }> };
      return Object.fromEntries(tables.map((t) => [t.name, t.companyRowCount]));
    };
    expect(await counts(seeded.token)).toEqual({
      categories: 5,
      customers: 12,
      products: 17,
      orders: 121,
      order_items: 309,
      "staging.flat_sales": 303,
    });
    expect(Object.values(await counts(empty.token))).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe("describe_schema", () => {
  type Table = {
    name: string;
    primaryKey: string[];
    foreignKeys: Array<{ columns: string[]; references: { table: string; columns: string[] } }>;
    unique: string[][];
    checks: string[];
    columns: Array<{ name: string; type: string; nullable: boolean; description: string | null }>;
  };

  it("describes the five normalized tables, with the company in every key", async () => {
    const reply = await callTool("describe_schema", {}, { token: seeded.token });
    const { tables } = reply.result!.structuredContent as { tables: Table[] };
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const table of tables) expect(table.primaryKey[0]).toBe("org_id");

    const orders = tables.find((t) => t.name === "orders")!;
    expect(orders.primaryKey).toEqual(["org_id", "order_id"]);
    // Step 12 adds the import an order came from (NULL for every other order).
    expect(orders.foreignKeys).toHaveLength(2);
    expect(orders.foreignKeys).toEqual(
      expect.arrayContaining([
        { columns: ["org_id", "customer_id"], references: { table: "customers", columns: ["org_id", "customer_id"] } },
        { columns: ["org_id", "import_id"], references: { table: "imports", columns: ["org_id", "import_id"] } },
      ]),
    );
    expect(orders.unique).toEqual([["org_id", "order_no"]]);

    const items = tables.find((t) => t.name === "order_items")!;
    expect(items.checks.some((check) => check.includes("quantity > 0"))).toBe(true);
    expect(items.columns.find((c) => c.name === "unit_price")).toMatchObject({ type: "numeric(12,2)", nullable: false, description: expect.stringContaining("on purpose") });
  });

  it("describes the flat spreadsheet on request", async () => {
    const reply = await callTool("describe_schema", { design: "flat" }, { token: seeded.token });
    const { tables } = reply.result!.structuredContent as { tables: Table[] };
    expect(tables.map((t) => [t.name, t.primaryKey])).toEqual([["staging.flat_sales", ["org_id", "row_no"]]]);
  });
});

describe("compare_designs", () => {
  type Comparison = {
    companyHasSalesData: boolean;
    flatCanAnswer: boolean;
    whyFlatCannotAnswer?: string;
    sameRows: number;
    differences: Array<{ key: string; kind: string; flat: Row | null; normalized: Row | null }>;
    anomalies: Array<{ kind: string; breaks: string; count: number; examples: string[] }>;
  };
  async function compare(token: string, question: string): Promise<Comparison> {
    const reply = await callTool("compare_designs", { question }, { token });
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    return reply.result!.structuredContent as Comparison;
  }

  it("shows Lahore's revenue inflated by a customer who moved, and why", async () => {
    const result = await compare(seeded.token, "revenue_by_city");
    const lahore = result.differences.find((d) => d.key === "Lahore");
    expect(lahore?.kind).toBe("different");
    expect(Number(lahore!.flat!.customers)).toBeGreaterThan(Number(lahore!.normalized!.customers));
    const cities = result.anomalies.find((a) => a.kind === "customer_with_several_cities");
    expect(cities).toMatchObject({ breaks: "3NF", count: 1, examples: ["Ayesha Traders: Islamabad, Lahore"] });
  });

  it("shows the misspelt category as its own row in the spreadsheet", async () => {
    const result = await compare(seeded.token, "revenue_by_category");
    expect(result.differences.find((d) => d.key === "Fastners")?.kind).toBe("only_in_flat");
    expect(result.anomalies.find((a) => a.kind === "product_with_several_categories")?.examples).toEqual([
      "Hex nut M8 (box of 100): Fasteners, Fastners",
    ]);
  });

  it("shows the revenue the spreadsheet loses in cells holding two products", async () => {
    const result = await compare(seeded.token, "average_order_value");
    const [whole] = result.differences;
    expect(whole?.key).toBe("(whole answer)");
    expect(Number(whole!.flat!.revenue)).toBeLessThan(Number(whole!.normalized!.revenue));
    expect(result.anomalies.find((a) => a.kind === "several_values_in_one_cell")).toMatchObject({ breaks: "1NF", count: 6 });
    expect(result.anomalies.find((a) => a.kind === "fact_stored_on_one_order")?.examples.join(" ")).toContain("Lucky Electric Co.");
  });

  it("agrees when the anomalies don't touch the question", async () => {
    const result = await compare(seeded.token, "orders_per_month");
    expect(result.differences).toEqual([]);
    expect(result.sameRows).toBe(12);
  });

  it("says the spreadsheet can't list products that never sold", async () => {
    const result = await compare(seeded.token, "products_never_sold");
    expect(result.flatCanAnswer).toBe(false);
    expect(result.whyFlatCannotAnswer).toMatch(/insert anomaly/);
  });

  it("finds nothing for a company with no data", async () => {
    const result = await compare(empty.token, "revenue_by_city");
    expect(result).toMatchObject({ companyHasSalesData: false, differences: [], anomalies: [] });
  });
});
