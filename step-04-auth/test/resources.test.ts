import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ERAS, type Era, callTool, openListenStream, rpc, testToken } from "./mcp";

// Notes as resources, checked the way a client uses them: over MCP requests.

type Note = { id: string; title: string; tag: string; body: string; createdAt: string };
type ListedResource = { uri: string; name: string; title?: string; description?: string; mimeType?: string };
type ReadResult = { contents: Array<{ uri: string; mimeType?: string; text?: string }> };

async function createNote(title: string, body: string, tag = "general"): Promise<Note> {
  const reply = await callTool("create_note", { title, body, tag });
  if (reply.result?.isError) throw new Error(reply.result.content[0]?.text);
  return reply.result?.structuredContent as Note;
}

async function listResources(era: Era = ERAS[1]): Promise<ListedResource[]> {
  const reply = await rpc<{ resources: ListedResource[] }>("resources/list", {}, { era });
  return reply.result?.resources ?? [];
}

function readResource(uri: string, era: Era = ERAS[1]) {
  return rpc<ReadResult>("resources/read", { uri }, { era, name: uri });
}

describe("notes as resources", () => {
  it("advertises the note://{id} template and the resources capability", async () => {
    const templates = await rpc<{ resourceTemplates: Array<{ uriTemplate: string; name: string }> }>(
      "resources/templates/list",
    );
    expect(templates.result?.resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}", name: "note" }),
    );

    const discover = await rpc<{ capabilities: { resources?: { listChanged?: boolean; subscribe?: boolean } } }>(
      "server/discover",
    );
    expect(discover.result?.capabilities.resources?.listChanged).toBe(true);
    // Notes are never edited, so there are no per-resource "updated" events to subscribe to.
    expect(discover.result?.capabilities.resources?.subscribe).toBeFalsy();
  });

  it.each(ERAS)("lists a new note, reads its text, and drops it after delete ($era)", async (era) => {
    const note = await createNote("Acme price list", "Bolts are 12 PKR each until March.", "supplier");
    const uri = `note://${note.id}`;

    const listed = (await listResources(era)).find((r) => r.uri === uri);
    expect(listed).toMatchObject({ name: note.id, title: "Acme price list", mimeType: "text/markdown" });
    expect(listed?.description).toContain("[supplier]");

    const read = await readResource(uri, era);
    expect(read.error).toBeUndefined();
    const content = read.result?.contents[0];
    expect(content).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(content?.text).toContain("# Acme price list");
    expect(content?.text).toContain("Bolts are 12 PKR each until March.");

    await callTool("delete_note", { id: note.id });
    expect((await listResources(era)).some((r) => r.uri === uri)).toBe(false);

    // Gone: -32602 with the URI in data, never an empty contents array.
    const missing = await readResource(uri, era);
    expect(missing.result).toBeUndefined();
    expect(missing.error).toMatchObject({ code: -32602, data: { uri } });
  });

  it("rejects a URI whose id isn't a note id", async () => {
    const reply = await readResource("note://not-a-uuid");
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("note://<id>");
  });

  it("suggests note ids for the template's {id} variable", async () => {
    const note = await createNote("Completion check", "Find me by id prefix.");
    const reply = await rpc<{ completion: { values: string[] } }>("completion/complete", {
      ref: { type: "ref/resource", uri: "note://{id}" },
      argument: { name: "id", value: note.id.slice(0, 8) },
    });
    expect(reply.result?.completion.values).toContain(note.id);
  });
});

describe("list-changed notifications on subscriptions/listen", () => {
  it("are acknowledged first, then sent when a note is created and when it is deleted", async () => {
    const stream = await openListenStream({ resourcesListChanged: true }, "listen-1");
    try {
      // The server must acknowledge the subscription before anything else.
      const ack = await stream.next();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(ack.params?._meta?.["io.modelcontextprotocol/subscriptionId"]).toBe("listen-1");
      expect(ack.params?.notifications).toMatchObject({ resourcesListChanged: true });

      const note = await createNote("Watch me", "Created while a client is listening.");
      const created = await stream.next();
      expect(created.method).toBe("notifications/resources/list_changed");
      expect(created.params?._meta?.["io.modelcontextprotocol/subscriptionId"]).toBe("listen-1");

      await callTool("delete_note", { id: note.id });
      const deleted = await stream.next();
      expect(deleted.method).toBe("notifications/resources/list_changed");
    } finally {
      await stream.close();
    }
  });

  it("reach every open stream, each written by its own request", async () => {
    // Two clients listening at once: the SDK's default bus would make the
    // create_note request write to both streams, which Workers refuse.
    const first = await openListenStream({ resourcesListChanged: true }, "listen-a");
    const second = await openListenStream({ resourcesListChanged: true }, "listen-b");
    try {
      await first.next();
      await second.next();
      await createNote("Two listeners", "Both should hear about this.");
      const [a, b] = await Promise.all([first.next(), second.next()]);
      expect(a.method).toBe("notifications/resources/list_changed");
      expect(a.params?._meta?.["io.modelcontextprotocol/subscriptionId"]).toBe("listen-a");
      expect(b.method).toBe("notifications/resources/list_changed");
      expect(b.params?._meta?.["io.modelcontextprotocol/subscriptionId"]).toBe("listen-b");
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("refuse a listen request with a foreign Host header, like the main handler", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "evil.example",
          authorization: `Bearer ${await testToken()}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "listen-x",
          method: "subscriptions/listen",
          params: { notifications: { resourcesListChanged: true }, _meta: ERAS[1].meta },
        }),
      }),
    );
    expect(response.status).toBe(403);
    await response.body?.cancel();
  });

  it("are not sent to a stream that didn't ask for them", async () => {
    const stream = await openListenStream({ toolsListChanged: true }, "listen-2");
    try {
      await stream.next(); // the acknowledgement
      await createNote("Nobody asked", "This stream only wants tool list changes.");
      await expect(stream.next(500)).rejects.toThrow("No message");
    } finally {
      await stream.close();
    }
  });
});
