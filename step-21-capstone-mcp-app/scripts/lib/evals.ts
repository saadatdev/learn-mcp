import { z } from "zod";

// Step 17: the pure parts of the eval harness (scripts/evals.ts): the case
// file's schema, how a model's tool choice is scored against a case, and the
// results table. No network and no secrets here, so all of it can be unit
// tested.

/** One eval case: a realistic request and what the server should make possible. */
export const evalCaseSchema = z.strictObject({
  /** Stable ID, used in the results table, e.g. "deadlines-01". */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  /** Who is asking: the request should be one a nonprofit director or staff member would really type. */
  persona: z.enum(["director", "staff"]),
  prompt: z.string().min(5).max(1000),
  expect: z.strictObject({
    /**
     * The tool the model should choose: one name, a list of names that are
     * all acceptable, or null when the right move is to call no tool (say, a
     * question the server can't answer).
     */
    tool: z.union([z.string().min(1), z.array(z.string().min(1)).min(1), z.null()]),
    /**
     * Arguments that must be present with these values. Only the keys given
     * here are checked (a subset match), so a harmless extra argument such as
     * a page size doesn't fail the case. Strings match case-insensitively.
     */
    args: z.record(z.string(), z.unknown()).optional(),
    /**
     * The widget the chosen tool should show, by name (e.g. "deadlines"),
     * or null for none. Checked against the tool's _meta.ui.resourceUri from
     * tools/list; the manual pass checks that the client really renders it.
     */
    widget: z.union([z.string().min(1), z.null()]).optional(),
  }),
  /**
   * Also run this case through the MCP connector (the tools really run). Only
   * allowed when every expected tool is read-only (readOnlyHint): the harness
   * refuses otherwise.
   */
  connector: z.boolean().optional(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

export const evalFileSchema = z.strictObject({
  /** A note for people reading the file; ignored by the harness. */
  about: z.string().optional(),
  cases: z.array(evalCaseSchema).min(1),
});

/** Parse a case file, failing on duplicate IDs as well as on schema errors. */
export function parseCases(json: unknown): EvalCase[] {
  const { cases } = evalFileSchema.parse(json);
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`Duplicate case id "${c.id}".`);
    seen.add(c.id);
  }
  return cases;
}

/** The widget name in a ui:// page URI: ui://missionhours/deadlines.0cceed9042.html -> deadlines. */
export function widgetName(resourceUri: unknown): string | null {
  if (typeof resourceUri !== "string") return null;
  const match = /^ui:\/\/[^/]+\/([a-z0-9-]+?)(?:\.[0-9a-f]+)?\.html$/.exec(resourceUri);
  return match ? match[1]! : null;
}

/** One tool as the harness needs it from tools/list. */
export type ServerTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  widget: string | null;
};

/** Read tools/list entries into ServerTools. */
export function toServerTools(listed: ReadonlyArray<Record<string, unknown>>): ServerTool[] {
  return listed.map((tool) => {
    const annotations = (tool.annotations ?? {}) as Record<string, unknown>;
    const meta = (tool._meta ?? {}) as { ui?: { resourceUri?: unknown } };
    return {
      name: String(tool.name),
      ...(typeof tool.description === "string" && { description: tool.description }),
      inputSchema: (tool.inputSchema ?? { type: "object" }) as Record<string, unknown>,
      readOnly: annotations.readOnlyHint === true,
      widget: widgetName(meta.ui?.resourceUri),
    };
  });
}

/** Deep subset match: every key in `expected` is in `actual` with a matching value. */
export function matches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string" && typeof actual === "string") return expected.trim().toLowerCase() === actual.trim().toLowerCase();
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((item, i) => matches(item, actual[i]));
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) => matches(value, (actual as Record<string, unknown>)[key]));
  }
  return Object.is(expected, actual);
}

/** The tools a case accepts, as a list ([] means "no tool"). */
export function acceptedTools(c: EvalCase): string[] {
  const { tool } = c.expect;
  return tool === null ? [] : Array.isArray(tool) ? tool : [tool];
}

/** What the model did for one case: the first tool it called (or none) and its arguments. */
export type Choice = { tool: string | null; args: Record<string, unknown>; stopReason: string | null };

export type Score = {
  id: string;
  prompt: string;
  expected: string;
  chosen: string;
  toolOk: boolean;
  argsOk: boolean;
  widgetOk: boolean;
  pass: boolean;
  note: string;
};

/** Score one case. A case passes only when the tool, the arguments and the widget are all right. */
export function score(c: EvalCase, choice: Choice, tools: readonly ServerTool[]): Score {
  const accepted = acceptedTools(c);
  const toolOk = accepted.length === 0 ? choice.tool === null : choice.tool !== null && accepted.includes(choice.tool);
  const argsOk = toolOk && (c.expect.args === undefined || matches(c.expect.args, choice.args));
  const chosenWidget = choice.tool ? (tools.find((t) => t.name === choice.tool)?.widget ?? null) : null;
  const widgetOk = c.expect.widget === undefined || (toolOk && chosenWidget === c.expect.widget);
  const notes: string[] = [];
  if (choice.stopReason === "refusal") notes.push("model refused");
  if (choice.tool && !tools.some((t) => t.name === choice.tool)) notes.push("unknown tool");
  if (toolOk && !argsOk) notes.push(`args ${JSON.stringify(choice.args).slice(0, 120)}`);
  if (toolOk && !widgetOk) notes.push(`widget ${chosenWidget ?? "none"}`);
  return {
    id: c.id,
    prompt: c.prompt,
    expected: accepted.length === 0 ? "(no tool)" : accepted.join(" or "),
    chosen: choice.tool ?? "(no tool)",
    toolOk,
    argsOk,
    widgetOk,
    pass: toolOk && argsOk && widgetOk,
    note: notes.join("; "),
  };
}

/**
 * Cases that may run through the MCP connector: marked connector: true and
 * expecting only read-only tools. Anything else is refused by name, so a write
 * tool can never run against the staging server from an eval.
 */
export function connectorCases(cases: readonly EvalCase[], tools: readonly ServerTool[]): { run: EvalCase[]; refused: string[] } {
  const readOnly = new Set(tools.filter((t) => t.readOnly).map((t) => t.name));
  const run: EvalCase[] = [];
  const refused: string[] = [];
  for (const c of cases) {
    if (!c.connector) continue;
    const accepted = acceptedTools(c);
    if (accepted.length > 0 && accepted.every((name) => readOnly.has(name))) run.push(c);
    else refused.push(c.id);
  }
  return { run, refused };
}

/** The read-only tools the connector run may expose: everything else stays disabled. */
export function readOnlyAllowlist(tools: readonly ServerTool[]): string[] {
  return tools.filter((t) => t.readOnly).map((t) => t.name).sort();
}

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

/** A Markdown results table with a summary line, for evals/results/. */
export function resultsTable(title: string, scores: readonly Score[], details: Record<string, string>): string {
  const passed = scores.filter((s) => s.pass).length;
  const lines = [
    `# ${title}`,
    "",
    ...Object.entries(details).map(([key, value]) => `- **${key}:** ${value}`),
    `- **Passed:** ${passed} of ${scores.length}`,
    "",
    "| Case | Prompt | Expected | Chosen | Tool | Args | Widget | Result | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...scores.map((s) =>
      [
        s.id,
        cell(s.prompt.length > 80 ? `${s.prompt.slice(0, 77)}...` : s.prompt),
        cell(s.expected),
        cell(s.chosen),
        s.toolOk ? "✅" : "❌",
        s.argsOk ? "✅" : "❌",
        s.widgetOk ? "✅" : "❌",
        s.pass ? "**pass**" : "**fail**",
        cell(s.note),
      ].join(" | "),
    ).map((row) => `| ${row} |`),
    "",
  ];
  return lines.join("\n");
}

/**
 * Step 18: the release gate on an eval run. Without a minimum, any failed case
 * blocks (step 17's rule). With one (0 to 1), the run blocks when the share of
 * passing cases is below it. A run with no cases always blocks: an eval that
 * measured nothing can't let a release through.
 */
export function releaseGate(total: number, failed: number, minPassRate: number | undefined): { passRate: number; blocked: boolean } {
  const passRate = total === 0 ? 0 : (total - failed) / total;
  if (minPassRate === undefined) return { passRate, blocked: total === 0 || failed > 0 };
  return { passRate, blocked: total === 0 || passRate < minPassRate };
}
