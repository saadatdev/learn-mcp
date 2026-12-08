import { expect } from "vitest";
import type { Client } from "pg";
import { copyDemoCompany } from "../scripts/lib/seed";
import { callTool, textOf } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { ownerClient } from "./owner-db";

// Signed-in test users with companies of their own, for the sales tool tests.
// Rows are set up as the owner and committed, which is fine because the test
// branch is wiped before every run.

export type TestCompany = { token: string; orgId: string };

/** Run `work` as the owner in one transaction, and commit it. */
export async function inOwnerTransaction(work: (client: Client) => Promise<void>): Promise<void> {
  const client = await ownerClient();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/** A newly signed-up user whose personal company has a copy of the demo data (or none). */
export async function userWithCompany(seeded: boolean): Promise<TestCompany> {
  const { accessToken } = await connect();
  const orgId = String(claimsOf(accessToken).org_id);
  if (seeded) await inOwnerTransaction(async (client) => void (await copyDemoCompany(client, orgId)));
  return { token: accessToken, orgId };
}

/** Call a tool that must succeed, and return its structured content and text. */
export async function callOk<T>(tool: string, args: Record<string, unknown>, company: TestCompany): Promise<{ data: T; text: string }> {
  const reply = await callTool(tool, args, { token: company.token });
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return { data: reply.result!.structuredContent as T, text: textOf(reply) };
}

/** Call a tool that must fail with a recoverable error, and return the error text. */
export async function callError(tool: string, args: Record<string, unknown>, company: TestCompany): Promise<string> {
  const reply = await callTool(tool, args, { token: company.token });
  expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
  return textOf(reply);
}
