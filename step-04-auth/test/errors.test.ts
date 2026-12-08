import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { withStoreErrors } from "../src/tools/errors";
import { callTool, testToken, textOf } from "./mcp";
import { claimsOf } from "./oauth";

// Every failure must come back as an isError result whose text tells the model
// what was wrong and what to do next, never as a raw exception message.

describe("invalid input gets a message that says how to fix it", () => {
  it.each([
    ["get_note", { id: "not-a-uuid" }, "id: Must be a note id (a UUID). Get the id from list_notes"],
    ["delete_note", {}, "id: Must be a note id (a UUID)"],
    ["create_note", { title: "", body: "x" }, "title: Required: a short title of 1 to 100 characters."],
    ["create_note", { body: "x" }, "title: Required: a short title of 1 to 100 characters."],
    ["create_note", { title: "x".repeat(101), body: "x" }, "keep the title to 100 characters and put the details in the body"],
    ["create_note", { title: "t" }, "body: Required: the note's text, 1 to 5,000 characters."],
    ["create_note", { title: "t", body: "x".repeat(5001) }, "Shorten it or split it into several notes."],
    ["create_note", { title: "t", body: "x", tag: "urgent" }, 'tag: Must be one of: customer, supplier, order, product, general. Use "general" if none fits.'],
    ["list_notes", { limit: 500 }, "limit: Must be a whole number from 1 to 50."],
    ["list_notes", { limit: 2.5 }, "limit: Must be a whole number from 1 to 50."],
    ["list_notes", { tag: "urgent" }, "tag: Must be one of"],
    ["list_notes", { offset: -1 }, "use the nextOffset from the previous page"],
  ])("%s %j", async (tool, args, expected) => {
    const reply = await callTool(tool, args);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain(expected);
  });
});

describe("a missing or unreadable note", () => {
  const MISSING = "00000000-0000-4000-8000-000000000000";

  it("get_note on a missing id points to list_notes", async () => {
    const reply = await callTool("get_note", { id: MISSING });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain(`No note has the id "${MISSING}"`);
    expect(textOf(reply)).toContain("Use list_notes");
  });

  it("delete_note on a missing id says nothing was deleted", async () => {
    const reply = await callTool("delete_note", { id: MISSING });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("nothing was deleted");
  });

  it("an unreadable note is reported clearly, without leaking the parse error, and can still be deleted", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    // Plant the bad value under this file's test user's own prefix.
    const { org_id, sub } = claimsOf(await testToken());
    const key = `org:${org_id}:user:${sub}:note:${id}`;
    await env.NOTES.put(key, "{not json");

    const read = await callTool("get_note", { id });
    expect(read.result?.isError).toBe(true);
    expect(textOf(read)).toContain("can't be read");
    expect(textOf(read)).toContain("delete_note");
    expect(textOf(read)).not.toContain("JSON");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.isError).toBeFalsy();
    expect(deleted.result?.structuredContent).toEqual({ deleted: { id, title: null } });
    expect(await env.NOTES.get(key)).toBeNull();
  });
});

describe("withStoreErrors turns a thrown error into a recoverable result", () => {
  it("hides the internal message, gives a reference and the tool's next step, and logs the details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = withStoreErrors("create_note", "Check with list_notes before trying again.", async () => {
      throw new Error("internal: connection reset by peer");
    });

    const result = await handler();
    expect(result).toMatchObject({ isError: true });
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toMatch(/^The notes store couldn't complete this create_note call \(error reference [0-9a-f]{8}\)\./);
    expect(text).toContain("Check with list_notes before trying again.");
    expect(text).not.toContain("connection reset");
    // The details went to the Worker's logs instead, under the same reference.
    const reference = /reference ([0-9a-f]{8})/.exec(text)![1];
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`"reference":"${reference}"`));
    log.mockRestore();
  });

  it("explains Cloudflare's daily limit and when it resets", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = withStoreErrors("create_note", "unused", async () => {
      throw new Error("KV put() limit exceeded for the day.");
    });
    const text = ((await handler()) as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain("daily usage limit");
    expect(text).toContain("00:00 UTC");
    log.mockRestore();
  });
});
