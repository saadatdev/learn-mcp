import { describe, expect, it } from "vitest";
import { ERAS, callTool, textOf } from "./mcp";

// Tests may share one KV store, so each test uses its own tags or ids and never
// assumes the store starts empty.

type NoteSummary = { id: string; title: string; tag: string; createdAt: string };
type Note = NoteSummary & { body: string };

describe("notes toolset", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      title: "Call Acme about late order",
      body: "Order 1042 is three days late. Ask for a new delivery date.",
      tag: "product",
    });
    expect(created.result?.isError).toBeFalsy();
    const note = created.result?.structuredContent as Note;
    expect(note).toMatchObject({ title: "Call Acme about late order", tag: "product" });
    // The id is in the text too, so the model can use it in its next call.
    expect(textOf(created)).toContain(note.id);

    const read = await callTool("get_note", { id: note.id });
    expect(read.result?.isError).toBeFalsy();
    expect(read.result?.structuredContent).toEqual(note);

    const listed = await callTool("list_notes", { tag: "product", limit: 50 });
    const page = listed.result?.structuredContent as { notes: NoteSummary[]; total: number };
    const { body: _body, ...summary } = note;
    expect(page.notes).toContainEqual(summary);
    // The list leaves out each note's text, to keep the reply small.
    expect(page.notes.every((n) => !("body" in n))).toBe(true);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.isError).toBeFalsy();
    expect(deleted.result?.structuredContent).toEqual({ deleted: { id: note.id, title: note.title } });

    // Gone now: reading or deleting it again is a clear, recoverable error.
    const readAgain = await callTool("get_note", { id: note.id });
    expect(readAgain.result?.isError).toBe(true);
    expect(textOf(readAgain)).toContain("list_notes");
    const deleteAgain = await callTool("delete_note", { id: note.id });
    expect(deleteAgain.result?.isError).toBe(true);
  });

  it("filters the list by tag", async () => {
    const supplier = await callTool("create_note", { title: "New supplier", body: "Bolt & Co.", tag: "supplier" });
    const customer = await callTool("create_note", { title: "New customer", body: "Rahim Traders", tag: "customer" });
    const supplierId = (supplier.result?.structuredContent as Note).id;
    const customerId = (customer.result?.structuredContent as Note).id;

    const listed = await callTool("list_notes", { tag: "supplier", limit: 50 });
    const ids = (listed.result?.structuredContent as { notes: NoteSummary[] }).notes.map((n) => n.id);
    expect(ids).toContain(supplierId);
    expect(ids).not.toContain(customerId);
  });

  it("defaults the tag to general", async () => {
    const created = await callTool("create_note", { title: "Untagged", body: "No tag given." });
    expect((created.result?.structuredContent as Note).tag).toBe("general");
  });

  it.each([
    ["create_note", { title: "", body: "Empty title" }],
    ["create_note", { title: "x".repeat(101), body: "Title too long" }],
    ["create_note", { title: "Bad tag", body: "Not in the enum", tag: "urgent" }],
    ["create_note", { title: "No body" }],
    ["get_note", { id: "not-a-uuid" }],
    ["delete_note", {}],
    ["list_notes", { limit: 500 }],
  ])("rejects bad input to %s: %j", async (tool, args) => {
    const reply = await callTool(tool, args);
    // The schema refuses it, and the model gets an error result it can correct.
    expect(reply.result?.isError).toBe(true);
  });
});

describe("the MCP server keeps no state between requests", () => {
  const TITLES = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i + 1}`);

  it.each(ERAS)("20 concurrent create_note calls each get their own note ($era)", async (era) => {
    // Fire all 20 at once, so their handling overlaps inside the same isolate.
    const replies = await Promise.all(
      TITLES.map((title, i) => callTool("create_note", { title, body: `Body of ${title}` }, { era, id: i + 1 })),
    );

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toMatchObject({ title: TITLES[i], body: `Body of ${TITLES[i]}` });
    });

    // Every call made its own note: 20 different ids.
    const ids = new Set(replies.map((r) => (r.result?.structuredContent as Note).id));
    expect(ids.size).toBe(20);
  });
});
