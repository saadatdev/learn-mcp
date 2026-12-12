import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state/user-state-client";
import type { UserState } from "../src/state/user-state";

// Step 11, prompt 3: every UserState object is named from the verified company
// AND user (org:<orgId>:user:<userId>). The same user ID in two companies
// (the same person in two companies, or two IDs that happen to match) must
// reach two different objects that share nothing.

const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

describe("UserState naming", () => {
  it("names the object org:<orgId>:user:<userId>, from the tenant only", () => {
    const { name } = userState({ orgId: "orgA", userId: "user7" });
    expect(name).toBe("org:orgA:user:user7");
  });

  it("refuses an ID that could break out of its part of the name", () => {
    expect(() => userState({ orgId: "orgA:user:x", userId: "u" })).toThrow();
    expect(() => userState({ orgId: "orgA", userId: "u:extra" })).toThrow();
    expect(() => userState({ orgId: "", userId: "u" })).toThrow();
  });

  it("gives the same user ID in two companies two different objects that share nothing", async () => {
    const userId = `same${unique()}`;
    const a = userState({ orgId: `orgA${unique()}`, userId });
    const b = userState({ orgId: `orgB${unique()}`, userId });
    expect(a.name).not.toBe(b.name);
    expect(exports.UserState.idFromName(a.name).equals(exports.UserState.idFromName(b.name))).toBe(false);

    // Each object records its own owner on first use...
    expect(await a.stub.claim(a.owner)).toEqual({ ok: true, owner: a.owner });
    expect(await b.stub.claim(b.owner)).toEqual({ ok: true, owner: b.owner });
    // ...and stays theirs: neither holds anything of the other's.
    await runInDurableObject(a.stub, async (instance: UserState) => expect(instance.whoseIsThis()).toEqual(a.owner));
    await runInDurableObject(b.stub, async (instance: UserState) => expect(instance.whoseIsThis()).toEqual(b.owner));
  });

  it("an object refuses a call stating another owner, even with the same user ID", async () => {
    const userId = `same${unique()}`;
    const a = userState({ orgId: `orgA${unique()}`, userId });
    const b = userState({ orgId: `orgB${unique()}`, userId });
    await a.stub.claim(a.owner);
    expect(await a.stub.claim(b.owner)).toEqual({ ok: false, reason: "not-yours" });
    await runInDurableObject(a.stub, async (instance: UserState) => expect(instance.whoseIsThis()).toEqual(a.owner));
  });

  it("the same user in the same company always reaches the same object", async () => {
    const tenant = { orgId: `org${unique()}`, userId: `user${unique()}` };
    await userState(tenant).stub.claim({ ...tenant });
    // A fresh stub, as another request (or another Worker copy) would make.
    expect(await userState(tenant).stub.whoseIsThis()).toEqual(tenant);
  });
});
