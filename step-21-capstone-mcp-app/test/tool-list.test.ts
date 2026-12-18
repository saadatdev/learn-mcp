import { beforeAll, describe, expect, it } from "vitest";
import { type TestCompany, userWithCompany } from "./companies";
import { callTool, listTools, textOf } from "./mcp";

// What clients see before calling anything: hosts decide whether to ask the
// user first from these annotations, so a missing hint is a real regression.
// Mission Hours v1 is read-only apart from note_unanswered, which only adds a
// row (not destructive) and logs the same open question once (idempotent).

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const EXPECTED_ANNOTATIONS = {
  who_am_i: READ_ONLY,
  todays_brief: READ_ONLY,
  program_numbers: READ_ONLY,
  class_status: READ_ONLY,
  term_numbers: READ_ONLY,
  demographics: READ_ONLY,
  grant_deadlines: READ_ONLY,
  grant_money: READ_ONLY,
  funder_history: READ_ONLY,
  budget_check: READ_ONLY,
  explore_data: READ_ONLY,
  read_skill: READ_ONLY,
  note_unanswered: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/**
 * The smallest valid arguments for each read-only tool, called as the
 * director of a nonprofit with the Harbor Writers sample data.
 * note_unanswered writes, so it isn't called here.
 */
const ARGUMENTS: Record<Exclude<keyof typeof EXPECTED_ANNOTATIONS, "note_unanswered">, Record<string, unknown>> = {
  who_am_i: {},
  todays_brief: {},
  program_numbers: {},
  class_status: {},
  term_numbers: {},
  demographics: { dimension: "grade_band" },
  grant_deadlines: {},
  grant_money: {},
  funder_history: {},
  budget_check: {},
  explore_data: { table: "grants", operation: "count" },
  read_skill: { skill: "board-prep" },
};

describe("tools/list", () => {
  it("lists exactly the Mission Hours tools", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual(Object.keys(EXPECTED_ANNOTATIONS).sort());
  });

  it.each(Object.entries(EXPECTED_ANNOTATIONS))("%s has a title, an output schema and the right hints", async (name, hints) => {
    const tool = (await listTools()).find((t) => t.name === name);
    expect(tool?.title).toBeTruthy();
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.annotations).toEqual(hints);
  });
});

describe("every successful call returns structured content and a text summary", () => {
  let director: TestCompany;
  beforeAll(async () => {
    director = await userWithCompany(true);
  }, 120_000);

  it.each(Object.entries(ARGUMENTS))("%s", async (name, args) => {
    const reply = await callTool(name, args, { token: director.token });
    expect(reply.result?.isError, JSON.stringify(reply.result)).toBeFalsy();
    expect(reply.result?.structuredContent).toBeTypeOf("object");
    // A short sentence for people and the model, not a dump of the JSON.
    const text = textOf(reply);
    expect(text.length).toBeGreaterThan(0);
    expect(text.trimStart().startsWith("{")).toBe(false);
  });
});
