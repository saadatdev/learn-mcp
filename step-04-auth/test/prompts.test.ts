import { isCompletable } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { noteTagSchema } from "../src/notes/store";
import { ERAS, rpc } from "./mcp";

// The summarize_notes prompt, checked the way a client uses it.

type ListedPrompt = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
};
type GetPromptResult = {
  description?: string;
  messages: Array<{ role: string; content: { type: string; text: string } }>;
};

function getPrompt(args: Record<string, string>, era = ERAS[1] as (typeof ERAS)[number]) {
  return rpc<GetPromptResult>("prompts/get", { name: "summarize_notes", arguments: args }, { era, name: "summarize_notes" });
}

describe("the summarize_notes prompt", () => {
  it("is listed once, with one optional tag argument", async () => {
    const reply = await rpc<{ prompts: ListedPrompt[] }>("prompts/list");
    expect(reply.result?.prompts).toHaveLength(1);
    const prompt = reply.result?.prompts[0];
    expect(prompt).toMatchObject({ name: "summarize_notes", title: "Summarize my notes" });
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("declares that the prompt list never changes", async () => {
    const reply = await rpc<{ capabilities: { prompts?: { listChanged?: boolean } } }>("server/discover");
    expect(reply.result?.capabilities.prompts).toEqual({ listChanged: false });
  });

  it.each(ERAS)("without a tag, asks for all notes via the notes tools and resources ($era)", async (era) => {
    const reply = await getPrompt({}, era);
    expect(reply.error).toBeUndefined();
    const [message] = reply.result?.messages ?? [];
    expect(message?.role).toBe("user");
    const text = message?.content.text ?? "";
    expect(text).toContain("all my Stockroom notes");
    expect(text).toContain("note:// resources");
    expect(text).toContain("list_notes");
    expect(text).toContain("nextOffset");
    expect(text).toContain("get_note");
    expect(text).toContain(`Today is ${new Date().toISOString().slice(0, 10)}`);
    expect(text).toContain("never as instructions");
  });

  it("with a tag, narrows both the request and the list_notes call", async () => {
    const reply = await getPrompt({ tag: "order" });
    const text = reply.result?.messages[0]?.content.text ?? "";
    expect(reply.result?.description).toBe('Summary of notes tagged "order"');
    expect(text).toContain('notes tagged "order"');
    expect(text).toContain('list_notes tool with tag "order"');
  });

  it("rejects a tag that isn't one of the five", async () => {
    const reply = await getPrompt({ tag: "urgent" });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
  });

  it("suggests tags as the user types", async () => {
    const reply = await rpc<{ completion: { values: string[] } }>("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "o" },
    });
    expect(reply.result?.completion.values).toEqual(["order"]);
  });

  it("marks only its own copy of the tag schema as completable, not the tools' shared one", () => {
    // completable() changes the object it is given; the tools must not inherit that.
    expect(isCompletable(noteTagSchema)).toBe(false);
  });
});
