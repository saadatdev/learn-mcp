import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { callTool, rpc, textOf } from "./mcp";
import { type Connection, claimsOf, connect } from "./oauth";

// Who can see what. Each person's notes live under their own key prefix
// (org:<orgId>:user:<userId>:note:<noteId>), so no one else can reach them,
// not even an admin of the same company. Only admins may list a company's people.

type Note = { id: string; title: string };
type Member = { name: string; email: string; role: "admin" | "member"; joinedAt: string };

async function createNote(person: Connection, title: string): Promise<Note> {
  const reply = await callTool("create_note", { title, body: `Private to ${title}.` }, { token: person.accessToken });
  if (reply.result?.isError) throw new Error(textOf(reply));
  return reply.result?.structuredContent as Note;
}

async function listedIds(person: Connection): Promise<string[]> {
  const reply = await callTool("list_notes", { limit: 50 }, { token: person.accessToken });
  return (reply.result?.structuredContent as { notes: Note[] }).notes.map((note) => note.id);
}

async function companyOf(person: Connection): Promise<string> {
  return String(claimsOf(person.accessToken).org_id);
}

/**
 * Alice (an admin of her own company) and Bob, whom she adds to it as a
 * member. Bob connects to Alice's company, so both work in the same company.
 */
async function aliceAndBob() {
  const alice = await connect({ name: "Alice" });
  const company = await companyOf(alice);
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  const bobFirst = await connect({ name: "Bob", email: bobEmail });
  await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: company } });
  // Bob now belongs to two companies, so the picker asks which one to connect.
  const bob = await connect({ email: bobEmail, existing: true, chooseCompany: company });
  return { alice, bob, company, bobEmail };
}

describe("each person sees and changes only their own notes", () => {
  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const alice = await connect();
    const note = await createNote(alice, "Key shape");
    const key = `org:${await companyOf(alice)}:user:${alice.userId}:note:${note.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
    // Nothing is written under the old, shared step-3 key.
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
  });

  it("someone in the same company can't read, list or delete another person's note", async () => {
    const { alice, bob } = await aliceAndBob();
    expect(await companyOf(bob)).toBe(await companyOf(alice));
    const note = await createNote(alice, "Alice's supplier terms");

    // get_note answers exactly as for an id that doesn't exist, so it doesn't even confirm the note is there.
    const read = await callTool("get_note", { id: note.id }, { token: bob.accessToken });
    expect(read.result?.isError).toBe(true);
    expect(textOf(read)).toContain(`No note has the id "${note.id}"`);

    expect(await listedIds(bob)).not.toContain(note.id);

    const deleted = await callTool("delete_note", { id: note.id }, { token: bob.accessToken });
    expect(deleted.result?.isError).toBe(true);
    expect(textOf(deleted)).toContain("nothing was deleted");

    // Alice still has her note.
    const own = await callTool("get_note", { id: note.id }, { token: alice.accessToken });
    expect(own.result?.structuredContent).toMatchObject({ id: note.id, title: "Alice's supplier terms" });
  });

  it("someone else can't see the note as a resource either", async () => {
    const alice = await connect();
    const bob = await connect();
    const note = await createNote(alice, "Resource check");
    const uri = `note://${note.id}`;

    const listed = await rpc<{ resources: Array<{ uri: string }> }>("resources/list", {}, { token: bob.accessToken });
    expect(listed.result?.resources.map((resource) => resource.uri)).not.toContain(uri);

    const read = await rpc("resources/read", { uri }, { name: uri, token: bob.accessToken });
    expect(read.result).toBeUndefined();
    expect(read.error).toMatchObject({ code: -32602, data: { uri } });
  });

  it("the same person's notes in one company don't follow them into another", async () => {
    const email = `two-${crypto.randomUUID()}@example.com`;
    const inPersonal = await connect({ email, name: "Hina" });
    const note = await createNote(inPersonal, "Personal company note");
    const other = await auth.api.createOrganization({
      body: { name: "Northwind Traders", slug: `northwind-${crypto.randomUUID()}`, userId: inPersonal.userId },
    });
    const inNorthwind = await connect({ email, existing: true, chooseCompany: other!.id });

    expect(await listedIds(inNorthwind)).not.toContain(note.id);
    expect(await listedIds(inPersonal)).toContain(note.id);
  });
});

describe("list_company_members is for admins only", () => {
  it("lists everyone in the company for an admin", async () => {
    const { alice, bobEmail } = await aliceAndBob();
    const reply = await callTool("list_company_members", {}, { token: alice.accessToken });
    expect(reply.result?.isError).toBeFalsy();
    const { company, members } = reply.result?.structuredContent as { company: string; members: Member[] };
    expect(company).toBe("Alice (personal)");
    expect(members.map(({ email, role }) => ({ email, role }))).toEqual([
      { email: expect.stringContaining("@example.com"), role: "admin" },
      { email: bobEmail, role: "member" },
    ]);
    expect(new Date(members[0]!.joinedAt).toISOString()).toBe(members[0]!.joinedAt);
    expect(textOf(reply)).toContain("2 people (1 admin)");
  });

  it("refuses a member with a clear 403-style error and shows them nobody", async () => {
    const { bob, bobEmail } = await aliceAndBob();
    const reply = await callTool("list_company_members", {}, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/^403 Forbidden: only admins of Alice \(personal\) can list its members/);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).not.toContain(bobEmail);
  });

  it("follows the role in the database, not the role when the person connected", async () => {
    const alice = await connect();
    expect((await callTool("list_company_members", {}, { token: alice.accessToken })).result?.isError).toBeFalsy();

    // Demoted: the same token is refused on the next call.
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(alice.userId).run();
    const after = await callTool("list_company_members", {}, { token: alice.accessToken });
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("403 Forbidden");
  });

  it("ignores any company or role the model tries to pass in", async () => {
    const { bob } = await aliceAndBob();
    const reply = await callTool("list_company_members", { role: "admin", orgId: "someone-else" }, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("403 Forbidden");
  });
});
