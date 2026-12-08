import { describe, expect, it, vi } from "vitest";
import { withToolErrors } from "../src/tools/errors";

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
