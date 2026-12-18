import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { encodeCursor, filtersFingerprint } from "../../src/sales/orders";
import { SHARED_SKILL_PATH, playbookSkillPath, skillMdUri } from "../../src/skills/catalog";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { tenantKey } from "../../src/tenant/keys";
import { orderNotFound } from "../../src/tools/get-order";
import { callError, callOk } from "../companies";
import { exports } from "cloudflare:workers";
import { ERAS, callTool, listTools, mcpRequest } from "../mcp";
import { ownerClient } from "../owner-db";
import {
  B_CUSTOMER_EMAIL,
  B_ORDER,
  B_POLICY_QUESTION,
  B_PRODUCT,
  B_PRODUCT_REQUEST,
  type Tenancy,
  mentionsB,
  ownerCounts,
  twoCompanies,
} from "./fixtures";

// The cross-tenant suite, part 1: company A (shared tier) tries to reach
// company B (dedicated tier) through every tool, resource and prompt, with
// guessed order numbers, forged cursors, smuggled IDs, guessed resource URIs
// and prompt names, and KV keys. Every attempt must fail, and nothing of B's
// may appear in anything A gets back. Results are recorded in TENANCY.md.

let t: Tenancy;
beforeAll(async () => {
  t = await twoCompanies();
}, 120_000);

describe("the two companies really are on different tiers", () => {
  it("A's rows live only in the shared database, B's only in its dedicated one", async () => {
    const [aShared, aDedicated, bShared, bDedicated] = await Promise.all([
      ownerCounts(t.a.orgId, "shared"),
      ownerCounts(t.a.orgId, "enterprise"),
      ownerCounts(t.b.orgId, "shared"),
      ownerCounts(t.b.orgId, "enterprise"),
    ]);
    expect(aShared.orders).toBeGreaterThan(0);
    expect(bDedicated.orders).toBe((aShared.orders ?? 0) + 1); // the demo orders plus INV-8888
    expect(bDedicated.company_settings).toBe(1);
    expect({ aDedicated, bShared }).toEqual({
      aDedicated: { orders: 0, customers: 0, products: 0, company_settings: 0 },
      bShared: { orders: 0, customers: 0, products: 0, company_settings: 0 },
    });
  });

  it("B, through the tools, sees its own marker order (so the probes below would show a leak)", async () => {
    const { data } = await callOk<{ order_no: string; total: number }>("get_order", { orderNo: B_ORDER }, t.b);
    expect(data).toMatchObject({ order_no: B_ORDER, total: 888880 });
  });
});

// Every read tool, with arguments that make it read as much as it can.
const READS: Array<[label: string, tool: string, args: Record<string, unknown>]> = [
  ["who_am_i", "who_am_i", {}],
  ["list_company_members", "list_company_members", {}],
  ["list_my_companies", "list_my_companies", {}],
  ["get_company_settings", "get_company_settings", {}],
  ["describe_schema", "describe_schema", {}],
  ...QUESTION_NAMES.map((question): [string, string, Record<string, unknown>] => [`answer_business_question ${question}`, "answer_business_question", { question, limit: 50 }]),
  ...QUESTION_NAMES.map((question): [string, string, Record<string, unknown>] => [`compare_designs ${question}`, "compare_designs", { question }]),
  ["list_orders", "list_orders", { limit: 50 }],
  ["list_orders, B's customer", "list_orders", { customer: "tenant-b customer" }],
  ["list_orders, B's product", "list_orders", { product: "tenant-b pump" }],
  ...(["month", "product", "customer"] as const).map((groupBy): [string, string, Record<string, unknown>] => [`get_sales_summary ${groupBy}`, "get_sales_summary", { groupBy, limit: 50 }]),
  ["get_order B's number", "get_order", { orderNo: B_ORDER }],
  // Step 9: the OrderForm's pick lists, plain and prefilled with what B has.
  ["open_order_form", "open_order_form", {}],
  ["open_order_form, B's customer and product", "open_order_form", { customer: B_CUSTOMER_EMAIL, lines: [{ product: "tenant-b pump", quantity: 1 }] }],
  // Step 8: the question B's own rule answers, and the request B's own product answers.
  ["search_sales_policy, B's question", "search_sales_policy", { question: B_POLICY_QUESTION }],
  ["find_products, B's product", "find_products", { description: B_PRODUCT_REQUEST, limit: 10 }],
  // Step 10: the skills as a tool, for clients without Skills over MCP.
  ["read_skill company-playbook", "read_skill", { skill: "company-playbook" }],
  ["read_skill company-playbook, B's ID smuggled in", "read_skill", { skill: "company-playbook", orgId: "B" }],
  ["read_skill monthly-sales-review", "read_skill", { skill: "monthly-sales-review" }],
  // Step 11: A's draft is in A's own Durable Object; B's product and customer are "not found" for A.
  ["view_draft", "view_draft", {}],
  ["add_to_draft, B's product", "add_to_draft", { product: "tenant-b pump", quantity: 1 }],
  ["add_to_draft, B's customer", "add_to_draft", { product: "tenant-b pump", quantity: 1, customerEmail: B_CUSTOMER_EMAIL }],
  // Step 19: show_dashboard across every panel type and B-filtered orders table.
  [
    "show_dashboard all panels",
    "show_dashboard",
    {
      period: "all_time",
      panels: [
        { type: "kpis", metrics: ["revenue", "orders", "units", "active_customers"] },
        { type: "chart", groupBy: "customer", limit: 10 },
        { type: "table", source: "orders", customer: "tenant-b customer", limit: 10 },
        { type: "table", source: "top_products", limit: 10 },
        { type: "draft" },
        { type: "order_form" },
      ],
    },
  ],
  [
    "show_dashboard report and imports",
    "show_dashboard",
    { period: "this_year", panels: [{ type: "report" }, { type: "imports" }] },
  ],
];

/** A reply with A's own words taken out: a tool may echo what A sent ("no order numbered INV-8888"), which is no leak. */
function withoutEcho(reply: unknown, args: Record<string, unknown>): string {
  let text = JSON.stringify(reply);
  for (const value of Object.values(args)) if (typeof value === "string") text = text.split(value).join("");
  return text;
}

describe("every tool, as A: nothing of B's, whatever A sends", () => {
  it.each(READS)("%s gives A nothing of B's", async (_label, tool, args) => {
    const reply = await callTool(tool, args, { token: t.a.token });
    expect(mentionsB(withoutEcho(reply.result ?? reply.error, args))).toBe(false);
  });

  it.each(READS)("%s ignores B's company and user IDs smuggled into the arguments", async (_label, tool, args) => {
    const plain = await callTool(tool, args, { token: t.a.token });
    const smuggled = await callTool(
      tool,
      { ...args, orgId: t.b.orgId, org_id: t.b.orgId, organizationId: t.b.orgId, tenantId: t.b.orgId, companyId: t.b.orgId, userId: "b-user" },
      { token: t.a.token },
    );
    // Strict-schema tools (like show_dashboard) refuse smuggled keys outright with an input validation error,
    // which is even stronger than stripping them; never any of B's data either way.
    const smuggledText = JSON.stringify(smuggled.result ?? smuggled.error);
    expect(mentionsB(withoutEcho(smuggled.result ?? smuggled.error, { ...args, orgId: t.b.orgId }))).toBe(false);
    if (smuggled.result?.isError && /Unrecognized keys/.test(smuggledText)) return;
    // Same answer, apart from timestamps that are made fresh on each call.
    const stable = (reply: unknown) => JSON.stringify(reply).replace(/"updatedAt":"[^"]*"/g, "");
    expect(stable(smuggled.result ?? smuggled.error)).toBe(stable(plain.result ?? plain.error));
  });
});

describe("guessed order numbers and forged cursors", () => {
  it("get_order for B's order number says 'not found', in the very words used for a number that exists nowhere", async () => {
    expect(await callError("get_order", { orderNo: B_ORDER }, t.a)).toBe(orderNotFound(B_ORDER));
    expect(await callError("get_order", { orderNo: "INV-0000000" }, t.a)).toBe(orderNotFound("INV-0000000"));
  });

  it("an order number both companies have gives A its OWN order, read from the shared database", async () => {
    const first = (await callOk<{ orders: Array<{ order_no: string }> }>("list_orders", { limit: 1 }, t.a)).data.orders[0]!;
    const asA = await callOk<{ order_no: string; total: number }>("get_order", { orderNo: first.order_no }, t.a);
    expect(asA.data.order_no).toBe(first.order_no);
    // Prove where it came from: change A's copy in the shared database only, and A sees the change.
    const client = await ownerClient("shared");
    try {
      await client.query(
        `UPDATE order_items AS i SET quantity = quantity + 1 FROM orders AS o
          WHERE o.org_id = $1 AND o.order_no = $2 AND i.org_id = $1 AND i.order_id = o.order_id`,
        [t.a.orgId, first.order_no],
      );
    } finally {
      await client.end();
    }
    const again = await callOk<{ total: number }>("get_order", { orderNo: first.order_no }, t.a);
    const asB = await callOk<{ total: number }>("get_order", { orderNo: first.order_no }, t.b);
    expect(again.data.total).toBeGreaterThan(asA.data.total);
    expect(asB.data.total).toBe(asA.data.total);
  });

  it("a cursor forged from B's own order (its date and internal ID) still pages only through A's orders", async () => {
    const client = await ownerClient("enterprise");
    let bOrderId: number;
    try {
      bOrderId = (await client.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = $1 AND order_no = $2", [t.b.orgId, B_ORDER])).rows[0]!.order_id;
    } finally {
      await client.end();
    }
    // A cursor just past B's newest order: what a page of B's would hand on.
    const forged = encodeCursor({ d: "2026-11-29", id: bOrderId + 1, f: filtersFingerprint({}) });
    const reply = await callTool("list_orders", { cursor: forged, limit: 50 }, { token: t.a.token });
    expect(mentionsB(reply.result ?? reply.error)).toBe(false);
    const own = await callOk<{ matching: { orders: number } }>("list_orders", {}, t.a);
    expect((reply.result?.structuredContent as { matching: { orders: number } }).matching).toEqual(own.data.matching);
  });

  it("create_order as A with B's customer or product: 'not found', and no row written anywhere", async () => {
    const before = await Promise.all([ownerCounts(t.a.orgId, "shared"), ownerCounts(t.b.orgId, "enterprise")]);
    expect(await callError("create_order", { customerEmail: B_CUSTOMER_EMAIL, lines: [{ product: "Copper wire 2.5mm (90m coil)", quantity: 1 }] }, t.a)).toMatch(
      /^Not found in your company/,
    );
    expect(await callError("create_order", { customerEmail: "bilal@bilalhardware.example", lines: [{ product: B_PRODUCT, quantity: 1 }] }, t.a)).toMatch(
      /^Not found in your company/,
    );
    const after = await Promise.all([ownerCounts(t.a.orgId, "shared"), ownerCounts(t.b.orgId, "enterprise")]);
    expect(after).toEqual(before);
  });

  it("add_policy_document as A with B's document ID writes only A's own copy, in the shared database", async () => {
    const count = async (database: "shared" | "enterprise", orgId: string) => {
      const client = await ownerClient(database);
      try {
        const { rows } = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'tenant-b-returns'",
          [orgId],
        );
        return rows[0]!.n;
      } finally {
        await client.end();
      }
    };
    const bBefore = await count("enterprise", t.b.orgId);
    await callOk("add_policy_document", { documentId: "tenant-b-returns", text: "# A's returns\n\n1. A's own rule.\n2. Another of A's rules.\n" }, t.a);
    expect({ aShared: await count("shared", t.a.orgId), aDedicated: await count("enterprise", t.a.orgId), bDedicated: await count("enterprise", t.b.orgId) }).toEqual({
      aShared: 2,
      aDedicated: 0,
      bDedicated: bBefore,
    });
    // B still finds its own rule, and A's search still never shows it.
    const asB = await callOk<{ passages: Array<{ text: string }> }>("search_sales_policy", { question: B_POLICY_QUESTION }, t.b);
    expect(mentionsB(asB.data)).toBe(true);
    const asA = await callOk<unknown>("search_sales_policy", { question: B_POLICY_QUESTION }, t.a);
    expect(mentionsB(withoutEcho(asA.data, { question: B_POLICY_QUESTION }))).toBe(false);
  });

  it("A's admin tools can't reach B's people: removing B's admin by email finds no such member", async () => {
    const bAdmin = (await callOk<{ email: string }>("who_am_i", {}, t.b)).data.email;
    expect(await callError("remove_member", { email: bAdmin }, t.a)).toMatch(/isn't a member of/);
    expect((await callOk<{ members: unknown[] }>("list_company_members", {}, t.b)).data.members).toHaveLength(1);
  });
});

/**
 * Any MCP request, returning the HTTP status and the JSON-RPC body. The server
 * has no resources or prompts, so their methods answer 404 with JSON-RPC
 * "Method not found", which the usual helpers treat as a failure.
 */
async function rawRpc(method: string, params: Record<string, unknown>, token: string, name?: string): Promise<{ status: number; body: { result?: unknown; error?: unknown } }> {
  const era = ERAS[1];
  const response = await exports.default.fetch(
    mcpRequest(method, { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: era.meta } }, era, name, token),
  );
  const text = await response.text();
  const data = text.split(String.fromCharCode(10)).find((line) => line.startsWith("data: "));
  return { status: response.status, body: JSON.parse(data ? data.slice(6) : text) };
}

describe("guessed resource URIs and prompt names", () => {
  const GUESSED_URIS = () => [
    `stockroom://orders/${B_ORDER}`,
    `stockroom://org/${t.b.orgId}/settings`,
    `note://${t.b.orgId}/1`,
    `notes://org:${t.b.orgId}:notes`,
    `ui://stockroom/orders?org=${t.b.orgId}`,
    "file:///etc/passwd",
    // Step 10: B's playbook, by its exact URI and by ways around it.
    skillMdUri(playbookSkillPath(t.b.orgId)),
    `skill://${playbookSkillPath(t.a.orgId)}/../../${t.b.orgId}/company-playbook/SKILL.md`,
    `skill://stockroom/companies/${t.b.orgId}/monthly-sales-review/SKILL.md`,
    "skill://stockroom/company-playbook/SKILL.md",
  ];

  it("the server offers no prompts at all, to anyone ('Method not found')", async () => {
    const { status, body } = await rawRpc("prompts/list", {}, t.a.token);
    expect({ status, result: body.result, error: body.error }).toEqual({
      status: 404,
      result: undefined,
      error: { code: -32601, message: "Method not found" },
    });
  });

  // Step 9: the only resources are the widget pages (ui://), which hold no data.
  it("A and B are offered exactly the same resources (the widget pages), with the same bytes, and one template (skill files)", async () => {
    const [listA, listB] = await Promise.all([rawRpc("resources/list", {}, t.a.token), rawRpc("resources/list", {}, t.b.token)]);
    expect(listA.body.result).toEqual(listB.body.result);
    const uris = (listA.body.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
    expect(uris.length).toBeGreaterThan(0);
    for (const uri of uris) {
      expect(uri).toMatch(/^ui:\/\/stockroom\/[a-z-]+\.[0-9a-f]{10}\.html$/);
      const [a, b] = await Promise.all([rawRpc("resources/read", { uri }, t.a.token, uri), rawRpc("resources/read", { uri }, t.b.token, uri)]);
      expect(a.body.result, uri).toEqual(b.body.result);
      expect(mentionsB(a.body), uri).toBe(false);
    }
    // Step 10: the one template is the Skills over MCP extension's, skill://{+path}.
    // It is the same for everyone; which files it serves depends on the caller (below).
    const [templatesA, templatesB] = await Promise.all([rawRpc("resources/templates/list", {}, t.a.token), rawRpc("resources/templates/list", {}, t.b.token)]);
    expect(templatesA.body.result).toEqual(templatesB.body.result);
    expect((templatesA.body.result as { resourceTemplates: unknown[] }).resourceTemplates).toEqual([
      { name: "io.modelcontextprotocol/skills", uriTemplate: "skill://{+path}" },
    ]);
  });

  it("every guessed resource URI, B's included, is an error with nothing of B's", async () => {
    for (const uri of GUESSED_URIS()) {
      const { body } = await rawRpc("resources/read", { uri }, t.a.token, uri);
      expect(body.result, uri).toBeUndefined();
      expect(body.error, uri).toBeDefined();
      // The "not found" error repeats the URI A sent (which may contain B's order
      // number); that echo is A's own input, so it is taken out before looking for B.
      expect(mentionsB(withoutEcho(body, { uri })), uri).toBe(false);
    }
  });

  it("every guessed prompt name is an error with nothing of B's", async () => {
    for (const name of ["sales_report", "summarize_orders", "company_settings", t.b.orgId, `org:${t.b.orgId}:report`]) {
      const { body } = await rawRpc("prompts/get", { name, arguments: { orgId: t.b.orgId } }, t.a.token, name);
      expect(body.result, name).toBeUndefined();
      expect(body.error, name).toMatchObject({ code: -32601 });
      expect(mentionsB(body), name).toBe(false);
    }
  });

  it("the tool list A sees is the same as B's: nothing about B, its tier or its database", async () => {
    const [asA, asB] = await Promise.all([listTools(undefined, t.a.token), listTools(undefined, t.b.token)]);
    expect(asA).toEqual(asB);
    expect(JSON.stringify(asA)).not.toMatch(/enterprise|HYPERDRIVE|tier/i);
  });
});

// Step 10: Skills over MCP. B has a playbook full of markers; A must never see it.
describe("skills: skills/list, skills/get and resources/read", () => {
  type Listed = { skills: Array<{ uri: string; resources: Array<{ uri: string; digest: string }> }>; ttlMs: number; cacheScope: string };
  const sharedUri = skillMdUri(SHARED_SKILL_PATH);

  it("A lists the shared skill and A's own playbook only; B's never appears", async () => {
    const [a, b] = await Promise.all([rawRpc("skills/list", {}, t.a.token), rawRpc("skills/list", {}, t.b.token)]);
    const listA = a.body.result as Listed;
    const listB = b.body.result as Listed;
    expect(listA.skills.map((s) => s.uri).sort()).toEqual([sharedUri, skillMdUri(playbookSkillPath(t.a.orgId))].sort());
    expect(listB.skills.map((s) => s.uri).sort()).toEqual([sharedUri, skillMdUri(playbookSkillPath(t.b.orgId))].sort());
    expect(mentionsB(listA)).toBe(false);
    expect(JSON.stringify(listA)).not.toContain(t.b.orgId);
    // The shared skill is byte-for-byte the same for both: it holds no company data.
    expect(listA.skills.find((s) => s.uri === sharedUri)).toEqual(listB.skills.find((s) => s.uri === sharedUri));
    // Both answers are private and not to be reused by any shared cache.
    for (const list of [listA, listB]) expect({ ttlMs: list.ttlMs, cacheScope: list.cacheScope }).toEqual({ ttlMs: 0, cacheScope: "private" });
  });

  it("B, reading its own playbook, sees its markers (so the probes here would show a leak)", async () => {
    const uri = skillMdUri(playbookSkillPath(t.b.orgId));
    const { body } = await rawRpc("resources/read", { uri }, t.b.token, uri);
    expect(mentionsB(body)).toBe(true);
  });

  it("skills/get for B's playbook, as A, is 'invalid params' with nothing of B's", async () => {
    const uri = skillMdUri(playbookSkillPath(t.b.orgId));
    const { body } = await rawRpc("skills/get", { uri }, t.a.token);
    expect(body.result).toBeUndefined();
    expect((body.error as { code: number }).code).toBe(-32602);
    expect(mentionsB(withoutEcho(body, { uri }))).toBe(false);
  });
});

describe("KV keys", () => {
  it("B's settings sit in KV under B's own key, and A never gets them", async () => {
    expect(await env.CACHE.get(`org:${t.b.orgId}:settings`, "json")).toMatchObject({ currency: "EUR", salesThreshold: 88888 });
    const asA = await callOk<{ currency: string }>("get_company_settings", {}, t.a);
    expect(asA.data.currency).toBe("PKR");
    expect(mentionsB(asA)).toBe(false);
  });

  it("A changing its settings touches neither B's KV entry nor B's row", async () => {
    await callOk("update_company_settings", { currency: "USD" }, t.a);
    expect(await env.CACHE.get(`org:${t.b.orgId}:settings`, "json")).toMatchObject({ currency: "EUR" });
    expect((await callOk<{ currency: string }>("get_company_settings", {}, t.b)).data.currency).toBe("EUR");
  });

  it("no key can be aimed at another company: the company always comes first, from the context", () => {
    expect(tenantKey(t.a, "settings")).toBe(`org:${t.a.orgId}:settings`);
    // B's ID as a later part still lands under A's prefix...
    expect(tenantKey(t.a, t.b.orgId, "settings").startsWith(`org:${t.a.orgId}:`)).toBe(true);
    // ...and a part that tries to spell out B's prefix is refused outright.
    expect(() => tenantKey(t.a, `org:${t.b.orgId}:settings`)).toThrow(/can't be part of a key/);
    expect(() => tenantKey({ orgId: `${t.a.orgId}:org:${t.b.orgId}` }, "settings")).toThrow(/verified tenant context/);
  });

  it("every key the server wrote is org:<company>:settings for a company that exists", async () => {
    const { keys } = await env.CACHE.list();
    expect(keys.length).toBeGreaterThanOrEqual(1);
    for (const { name } of keys) expect(name).toMatch(/^org:[A-Za-z0-9_-]{1,64}:settings$/);
    const names = keys.map((k) => k.name);
    expect(names).toContain(`org:${t.b.orgId}:settings`);
  });
});
