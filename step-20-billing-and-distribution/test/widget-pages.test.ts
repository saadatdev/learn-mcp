import { beforeAll, describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_PAGES, type WidgetName } from "../src/ui/widgets.generated";
import { type TestCompany, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { rpc } from "./mcp";

// Step 9: the widget pages as a client sees them over /mcp. The build
// (scripts/build-widgets.ts) makes each React widget one self-contained HTML
// page; the server lists and serves those pages as ui:// resources with the
// MCP Apps MIME type. They hold no data, so every company gets the same bytes.

const NAMES = Object.keys(WIDGET_PAGES) as WidgetName[];

type ResourceList = { resources: Array<{ uri: string; name: string; mimeType?: string }> };
type ResourceRead = {
  contents: Array<{ uri: string; mimeType?: string; text?: string; _meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } } }>;
};

let shared: TestCompany;
let enterprise: TestCompany;

beforeAll(async () => {
  [shared, enterprise] = await Promise.all([userWithCompany(false), userWithEnterpriseCompany(false)]);
}, 120_000);

async function readPage(uri: string, token: string): Promise<ResourceRead["contents"][number]> {
  const reply = await rpc<ResourceRead>("resources/read", { uri }, { name: uri, token });
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.contents).toHaveLength(1);
  return reply.result!.contents[0]!;
}

describe("the widget pages (ui:// resources)", () => {
  it("the build made the widgets: orders table, sales chart, order form, (step 14) report progress, (step 19) dashboard and (step 20) plan usage", () => {
    expect(NAMES.sort()).toEqual(["dashboard", "order-form", "orders-table", "plan-usage", "sales-chart", "task-status"]);
  });

  it("resources/list offers exactly those pages, each as MCP Apps HTML", async () => {
    const reply = await rpc<ResourceList>("resources/list", {}, { token: shared.token });
    const listed = reply.result!.resources.map((r) => ({ uri: r.uri, mimeType: r.mimeType })).sort((a, b) => a.uri.localeCompare(b.uri));
    const expected = NAMES.map((name) => ({ uri: WIDGET_PAGES[name].uri, mimeType: RESOURCE_MIME_TYPE })).sort((a, b) => a.uri.localeCompare(b.uri));
    expect(listed).toEqual(expected);
    expect(RESOURCE_MIME_TYPE).toBe("text/html;profile=mcp-app");
  });

  it.each(NAMES)("%s: read back whole, self-contained, with no outside origins and nothing client-specific", async (name) => {
    const page = await readPage(WIDGET_PAGES[name].uri, shared.token);
    expect(page.uri).toBe(WIDGET_PAGES[name].uri);
    expect(page.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(page.text).toBe(WIDGET_PAGES[name].html);
    expect(page._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [] });

    const html = page.text!;
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('<script type="module">');
    // Everything is inline: no script, stylesheet, font or frame is fetched from anywhere.
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<iframe\b/i);
    // Our stylesheet loads nothing either. (Only the <style> block: the bundled
    // libraries' JavaScript mentions URLs, e.g. new URL("https://…"), without fetching them.)
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    expect(css.length).toBeGreaterThan(0);
    expect(css).not.toMatch(/@import|url\(/i);
    // Standard MCP Apps only: no ChatGPT-only API.
    expect(html).not.toContain("window.openai");
    // The URI names this exact content, so a changed widget gets a new URI.
    expect(WIDGET_PAGES[name].uri).toMatch(new RegExp(`^ui://stockroom/${name}\\.[0-9a-f]{10}\\.html$`));
    expect(WIDGET_PAGES[name].bytes).toBeLessThan(1_500_000);
  });

  it("every company, shared or enterprise tier, gets byte-for-byte the same pages: they hold no data", async () => {
    for (const name of NAMES) {
      const [a, b] = await Promise.all([readPage(WIDGET_PAGES[name].uri, shared.token), readPage(WIDGET_PAGES[name].uri, enterprise.token)]);
      expect(a.text, name).toBe(b.text);
      expect(a.text, name).not.toContain(shared.orgId);
      expect(a.text, name).not.toContain(enterprise.orgId);
    }
  });

  it("an unknown ui:// URI is an error, not a page", async () => {
    const uri = "ui://stockroom/orders-table.0000000000.html";
    // The error may come back in a 200 JSON-RPC reply or with an HTTP error status (rpc throws then).
    const outcome = await rpc("resources/read", { uri }, { name: uri, token: shared.token }).then(
      (reply) => ({ result: reply.result, error: reply.error as unknown }),
      (error: Error) => ({ result: undefined, error: error.message as unknown }),
    );
    expect(outcome.result).toBeUndefined();
    expect(outcome.error).toBeDefined();
  });

  it("plan-usage lays out each usage label and count apart, with a space between them, and holds no checkout form", () => {
    const html = WIDGET_PAGES["plan-usage"].html;
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    expect(css).toMatch(/\.line\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between/i);
    // The compiled UsageBar renders className:"line" with a literal " " between the label span and the num span,
    // so neither layout nor plain text runs "tool calls" into "0 of 1,000".
    expect(html).toMatch(/className:\s*"line"[\s\S]{0,120}" "\s*,[\s\S]{0,120}className:\s*"num"/);
    // No checkout form or card input elements rendered inside the widget iframe.
    expect(html).not.toMatch(/jsxs?\("form"|jsxs?\("input"/);
  });

  it("without a token there are no pages either", async () => {
    await expect(rpc("resources/list", {}, { token: "not-a-token" })).rejects.toThrow(/HTTP 401/);
  });
});
