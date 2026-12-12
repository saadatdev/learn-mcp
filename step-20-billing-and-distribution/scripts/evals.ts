import { mkdir, readFile, writeFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { type Choice, type EvalCase, type Score, type ServerTool, connectorCases, parseCases, readOnlyAllowlist, releaseGate, resultsTable, score, toServerTools } from "./lib/evals.ts";

// npm run evals                          both parts, every case in evals/cases.json
// npm run evals -- --choice-only         part 1 only
// npm run evals -- --connector-only      part 2 only
// npm run evals -- --cases evals/cases.example.json --limit 3
// npm run evals -- --min-pass-rate 0.9   step 18: the release gate (CI, RELEASE.md)
//
// Step 17's automated eval, in two parts (README prompt 4):
//
//  1. CHOICE ONLY. Reads the tool definitions from the deployed server's
//     tools/list, sends each case's prompt to the Claude API with those
//     definitions as ordinary tools, and records which tool and arguments the
//     model chose. Nothing runs: the reply is read and thrown away.
//  2. MCP CONNECTOR. The cases marked "connector": true run with the deployed
//     server attached through the Claude API's MCP connector, so the model's
//     tool calls really reach the server. Only read-only tools (readOnlyHint)
//     are enabled, and a case expecting any other tool is refused: an eval
//     must never write to a company's data. The connector returns no widgets,
//     so widgets are checked against tools/list here and seen in the manual pass.
//
// Each part writes a Markdown results table to evals/results/.
//
// Needs, in .dev.vars (never committed; .dev.vars.example lists them):
//   ANTHROPIC_API_KEY  or a Console sign-in with `ant auth login`
//   EVAL_MCP_URL       the deployed server's https://.../mcp URL
//   EVAL_MCP_TOKEN     an access token for a test user in a test company
//                      (MCP Inspector's Quick OAuth flow gives one). It is sent
//                      to the deployed server and, in part 2, to the Claude API
//                      as the connector's authorization_token, so use a test
//                      account, never a real customer's.
// It costs a little per run (one model call per case per part). The token is
// never printed or written to the results.
//
// Step 18: the exit code is the release gate. Without --min-pass-rate any
// failed case exits 1 (as in step 17). With --min-pass-rate <0..1>, it exits 1
// only when the share of passing cases, across both parts, is below it: the
// gate a release runs before production (step 20 has one environment,
// production, so EVAL_MCP_URL is its /mcp).

const MODEL = "claude-opus-5-5";
const SERVER_NAME = "stockroom";
const CONNECTOR_BETA = "mcp-client-2025-11-20";
const PROTOCOL = "2026-07-28";
// Kept short and neutral on purpose: the eval measures the server's tool
// names, descriptions and schemas, not a system prompt that steers the model.
const SYSTEM = "You are an assistant connected to the user's company sales server (Stockroom). Use its tools when they help with the request.";

type Options = { casesPath: string; choice: boolean; connector: boolean; limit: number | undefined; minPassRate: number | undefined };

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { casesPath: "evals/cases.json", choice: true, connector: true, limit: undefined, minPassRate: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--choice-only") options.connector = false;
    else if (arg === "--connector-only") options.choice = false;
    else if (arg === "--cases") options.casesPath = argv[++i] ?? options.casesPath;
    else if (arg === "--limit") options.limit = Number(argv[++i]);
    else if (arg === "--min-pass-rate") options.minPassRate = Number(argv[++i]);
    else throw new Error(`Unknown option ${arg}. Use --choice-only, --connector-only, --cases <file>, --limit <n> or --min-pass-rate <0..1>.`);
  }
  if (options.minPassRate !== undefined && !(options.minPassRate >= 0 && options.minPassRate <= 1)) {
    throw new Error("--min-pass-rate must be a number from 0 to 1, for example 0.9.");
  }
  if (!options.choice && !options.connector) throw new Error("--choice-only and --connector-only together run nothing.");
  return options;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .dev.vars (see .dev.vars.example).`);
  return value;
}

/** The deployed server's URL, which must be https: the MCP connector only reaches public https servers. */
function serverUrl(): string {
  const url = new URL(required("EVAL_MCP_URL"));
  if (url.protocol !== "https:") throw new Error("EVAL_MCP_URL must be the deployed https://.../mcp URL (the MCP connector can't reach localhost).");
  return url.toString();
}

/** One JSON-RPC reply, sent as plain JSON or as one Server-Sent Event. */
async function readJsonRpc(response: Response): Promise<{ result?: Record<string, unknown>; error?: { message?: string } }> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error("The server answered with an event stream that had no data line.");
    return JSON.parse(data.slice("data: ".length));
  }
  return JSON.parse(body);
}

/** Every tool the token's user can see, through tools/list (all pages), as a 2026-07-28 client asks. */
async function listTools(url: string, token: string): Promise<ServerTool[]> {
  const listed: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: page + 1,
        method: "tools/list",
        params: {
          ...(cursor && { cursor }),
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    // The status only: the response of a failed sign-in can echo request details.
    if (!response.ok) throw new Error(`tools/list failed with HTTP ${response.status}. Is EVAL_MCP_TOKEN still valid?`);
    const reply = await readJsonRpc(response);
    if (reply.error || !reply.result) throw new Error(`tools/list returned an error: ${reply.error?.message ?? "no result"}`);
    listed.push(...((reply.result.tools as Record<string, unknown>[]) ?? []));
    cursor = typeof reply.result.nextCursor === "string" ? reply.result.nextCursor : undefined;
    if (!cursor) break;
  }
  if (listed.length === 0) throw new Error("tools/list returned no tools.");
  return toServerTools(listed);
}

/** Part 1: the model sees the tools as plain definitions; read its first tool_use block, run nothing. */
async function choose(client: Anthropic, c: EvalCase, tools: readonly ServerTool[]): Promise<Choice> {
  const definitions: Anthropic.Tool[] = tools.map((tool, i) => ({
    name: tool.name,
    ...(tool.description && { description: tool.description }),
    input_schema: { type: "object", ...tool.inputSchema } as Anthropic.Tool.InputSchema,
    // Cache the tool list: it is the same for every case.
    ...(i === tools.length - 1 && { cache_control: { type: "ephemeral" as const } }),
  }));
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: SYSTEM,
    // tool_choice stays "auto": forcing a tool would stop measuring the choice
    // (and Opus 5.5 rejects forced tool_choice anyway).
    tools: definitions,
    messages: [{ role: "user", content: c.prompt }],
  });
  const use = response.content.find((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
  return { tool: use?.name ?? null, args: (use?.input as Record<string, unknown>) ?? {}, stopReason: response.stop_reason };
}

/** Part 2: the deployed server attached through the MCP connector, read-only tools only; read the first mcp_tool_use block. */
async function chooseThroughConnector(client: Anthropic, c: EvalCase, url: string, token: string, allow: readonly string[]): Promise<Choice & { toolError: boolean }> {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: SYSTEM,
    betas: [CONNECTOR_BETA],
    mcp_servers: [{ type: "url", url, name: SERVER_NAME, authorization_token: token }],
    tools: [
      {
        type: "mcp_toolset",
        mcp_server_name: SERVER_NAME,
        // Everything off, then only the read-only tools back on.
        default_config: { enabled: false },
        configs: Object.fromEntries(allow.map((name) => [name, { enabled: true }])),
      },
    ],
    messages: [{ role: "user", content: c.prompt }],
  });
  const use = response.content.find((block) => block.type === "mcp_tool_use");
  const result = use && response.content.find((block) => block.type === "mcp_tool_result" && block.tool_use_id === use.id);
  return {
    tool: use?.type === "mcp_tool_use" ? use.name : null,
    args: use?.type === "mcp_tool_use" ? ((use.input as Record<string, unknown>) ?? {}) : {},
    stopReason: response.stop_reason,
    toolError: result?.type === "mcp_tool_result" && result.is_error === true,
  };
}

async function save(name: string, markdown: string): Promise<string> {
  await mkdir("evals/results", { recursive: true });
  const path = `evals/results/${name}`;
  await writeFile(path, markdown);
  return path;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const all = parseCases(JSON.parse(await readFile(options.casesPath, "utf8")));
  const cases = options.limit ? all.slice(0, options.limit) : all;
  const url = serverUrl();
  const token = required("EVAL_MCP_TOKEN");
  // No key argument: the SDK reads ANTHROPIC_API_KEY, or a Console sign-in from `ant auth login`.
  const client = new Anthropic();
  const tools = await listTools(url, token);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const details = { Model: MODEL, Server: new URL(url).host, Cases: options.casesPath, Tools: String(tools.length), Run: new Date().toISOString() };
  console.log(`${tools.length} tools from ${new URL(url).host}, ${cases.length} cases.`);

  let failed = 0;
  let total = 0;
  if (options.choice) {
    const scores: Score[] = [];
    for (const c of cases) {
      const choice = await choose(client, c, tools).catch((error: unknown) => ({ tool: null, args: {}, stopReason: `error: ${(error as Error).message.slice(0, 80)}` }));
      const s = score(c, choice, tools);
      if (choice.stopReason?.startsWith("error")) s.note = [s.note, choice.stopReason].filter(Boolean).join("; ");
      scores.push(s);
      console.log(`${s.pass ? "pass" : "FAIL"}  ${c.id}  expected ${s.expected}, chose ${s.chosen}${s.note ? `  (${s.note})` : ""}`);
    }
    failed += scores.filter((s) => !s.pass).length;
    total += scores.length;
    console.log(`Choice-only results: ${await save(`api-choice-${stamp}.md`, resultsTable("Choice-only eval (Claude API, tools from tools/list)", scores, details))}`);
  }

  if (options.connector) {
    const { run, refused } = connectorCases(cases, tools);
    if (refused.length > 0) console.log(`Not run through the connector (they expect a tool that isn't read-only): ${refused.join(", ")}`);
    const allow = readOnlyAllowlist(tools);
    const scores: Score[] = [];
    for (const c of run) {
      const choice = await chooseThroughConnector(client, c, url, token, allow).catch((error: unknown) => ({
        tool: null,
        args: {},
        stopReason: `error: ${(error as Error).message.slice(0, 80)}`,
        toolError: false,
      }));
      const s = score(c, choice, tools);
      const notes = [s.note, choice.toolError ? "tool returned an error" : "", choice.stopReason?.startsWith("error") ? choice.stopReason : ""].filter(Boolean);
      s.note = notes.join("; ");
      // A tool that ran but failed is a failed case, even if the choice was right.
      if (choice.toolError) s.pass = false;
      scores.push(s);
      console.log(`${s.pass ? "pass" : "FAIL"}  ${c.id}  expected ${s.expected}, ran ${s.chosen}${s.note ? `  (${s.note})` : ""}`);
    }
    failed += scores.filter((s) => !s.pass).length;
    total += scores.length;
    const connectorDetails = { ...details, "Enabled tools": allow.join(", "), Refused: refused.join(", ") || "none" };
    console.log(`Connector results: ${await save(`api-connector-${stamp}.md`, resultsTable("MCP connector eval (read-only tools, really run)", scores, connectorDetails))}`);
  }
  const { passRate, blocked } = releaseGate(total, failed, options.minPassRate);
  console.log(`Pass rate: ${total - failed}/${total} (${(passRate * 100).toFixed(1)}%)${options.minPassRate === undefined ? "" : `, gate ${(options.minPassRate * 100).toFixed(1)}%`}.`);
  if (blocked && options.minPassRate !== undefined) console.log("Release gate: BLOCKED. The pass rate is below the gate.");
  process.exitCode = blocked ? 1 : 0;
}

main().catch((error: unknown) => {
  // The message only: an SDK error object can carry request details.
  console.error(`evals: ${(error as Error).message}`);
  process.exitCode = 1;
});
