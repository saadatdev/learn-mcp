import { describe, expect, it } from "vitest";
import { callTool, listTools, textOf } from "./mcp";

// What clients see before calling anything: hosts decide whether to ask the
// user first from these annotations, so a missing hint is a real regression.

const EXPECTED_ANNOTATIONS = {
  list_notes: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_note: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_note: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  delete_note: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  who_am_i: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_company_members: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

describe("tools/list", () => {
  it("lists the four notes tools, who_am_i and list_company_members", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes", "who_am_i"]);
  });

  it.each(Object.entries(EXPECTED_ANNOTATIONS))("%s has a title, an output schema and the right hints", async (name, hints) => {
    const tool = (await listTools()).find((t) => t.name === name);
    expect(tool?.title).toBeTruthy();
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.annotations).toEqual(hints);
  });
});

describe("every successful call returns structured content and a text summary", () => {
  it("for all four tools", async () => {
    const created = await callTool("create_note", { title: "Shape check", body: "Checking result shapes." });
    const id = (created.result?.structuredContent as { id: string }).id;
    const replies = [
      created,
      await callTool("list_notes", { limit: 1 }),
      await callTool("get_note", { id }),
      await callTool("delete_note", { id }),
    ];

    for (const reply of replies) {
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toBeTypeOf("object");
      // A short sentence for people and the model, not a dump of the JSON.
      const text = textOf(reply);
      expect(text.length).toBeGreaterThan(0);
      expect(text.trimStart().startsWith("{")).toBe(false);
    }
  });
});
