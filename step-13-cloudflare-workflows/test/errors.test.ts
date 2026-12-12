import { describe, expect, it, vi } from "vitest";
import { loggableError, withToolErrors } from "../src/tools/errors";

// Every failure must come back as an isError result whose text tells the model
// what to do next, never as a raw exception message.

describe("withToolErrors turns a thrown error into a recoverable result", () => {
  it("hides the internal message, gives a reference and the tool's next step, and logs the details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = withToolErrors("answer_business_question", "Nothing was changed; try again in a moment.", async () => {
      throw new Error('relation "orders" does not exist at ep-secret-host.neon.tech');
    });

    const result = await handler();
    expect(result).toMatchObject({ isError: true });
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toMatch(/^The answer_business_question call failed on the server \(error reference [0-9a-f]{8}\)\./);
    expect(text).toContain("Nothing was changed; try again in a moment.");
    // No table names or hosts reach the model.
    expect(text).not.toContain("orders");
    expect(text).not.toContain("neon.tech");
    // The details went to the Worker's logs instead, under the same reference.
    const reference = /reference ([0-9a-f]{8})/.exec(text)![1];
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`"reference":"${reference}"`));
    log.mockRestore();
  });

  it("passes a successful result through untouched", async () => {
    const handler = withToolErrors("who_am_i", "unused", async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    expect(await handler()).toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});

describe("what reaches the logs", () => {
  /** A Postgres error as pg builds it: a code, and a message and detail that quote the row. */
  function postgresError() {
    return Object.assign(new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'), {
      code: "23505",
      detail: "Key (org_id, email)=(org_a, ali@example.com) already exists.",
      constraint: "customers_org_id_email_key",
      table: "customers",
      schema: "public",
    });
  }

  it("keeps only the SQLSTATE code, constraint and table of a Postgres error", () => {
    expect(loggableError(postgresError())).toEqual({
      kind: "postgres",
      code: "23505",
      constraint: "customers_org_id_email_key",
      table: "customers",
    });
  });

  it("never logs a Postgres error's message, detail or stack", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await withToolErrors("create_order", "Nothing was saved.", async () => {
      throw postgresError();
    })();
    const logged = String(log.mock.calls[0]?.[0]);
    expect(logged).toContain('"code":"23505"');
    expect(logged).not.toContain("ali@example.com");
    expect(logged).not.toContain("Key (");
    expect(logged).not.toContain("duplicate key");
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).not.toContain("ali@example.com");
    expect(text).not.toContain("23505");
    log.mockRestore();
  });

  it("keeps the message and stack of our own errors, which hold no rows", () => {
    expect(loggableError(new Error("create_order wrote fewer lines than it was given"))).toMatchObject({
      name: "Error",
      message: "create_order wrote fewer lines than it was given",
    });
    // A code that isn't a SQLSTATE (Node's ECONNRESET) is not a Postgres error.
    expect(loggableError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toMatchObject({ message: "socket hang up" });
  });
});
