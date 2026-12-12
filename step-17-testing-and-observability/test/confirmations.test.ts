import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { CONFIRMATION_TTL_SECONDS, CONFIRM_INPUT_KEY, argumentsDigest, confirmationBinding } from "../src/security/confirm";
import { type TestCompany, callOk, userWithCompany } from "./companies";
import { ERAS, type Era, type RpcReply, type ToolReply, callTool, confirmationTokenOf, eraWithCapabilities, rpc, textOf } from "./mcp";
import { claimsOf, connect, registerClient } from "./oauth";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 16, prompt 4: confirmations for the six destructive tools, through /mcp.
//
// Two ways to ask (src/security/confirm.ts):
//  - elicitation: a 2026-07-28 client that declares form elicitation gets
//    input_required with a sealed requestState and a one-field form ("type
//    UPDATE to confirm"); the retry carries the state and the answer;
//  - two-call fallback: any other client gets "Confirmation needed" with a
//    sealed confirmationToken, and must call again with the same arguments.
// Either way the state is HMAC-sealed, bound to the company, user and app,
// tied to the exact arguments, and expires in 5 minutes. Every refusal below
// also checks that nothing changed.

const FORM_ERA = eraWithCapabilities({ elicitation: { form: {} } });

type Settings = { currency: string; fiscalYearStart: number };
type Who = TestCompany & { userId: string; clientId: string };

const who = (company: TestCompany): Who => {
  const claims = claimsOf(company.token);
  return { ...company, userId: String(claims.sub), clientId: String(claims.azp ?? claims.client_id) };
};

/** A new company with its owner (an admin). Fresh per test: the write limit (20 a minute) counts refused calls too. */
const newAdmin = async (seeded = false): Promise<Who> => who(await userWithCompany(seeded));

/** Another person in `company`, with this role, connected through the usual app (or `clientId`). */
async function joined(company: TestCompany, role: "admin" | "member", clientId?: string): Promise<Who> {
  const email = `joined-${crypto.randomUUID()}@example.com`;
  const first = await connect({ email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: company.orgId } });
  const here = await connect({ email, existing: true, chooseCompany: company.orgId, clientId });
  return who({ token: here.accessToken, ...sharedTenant(company.orgId) });
}

const settingsOf = async (admin: TestCompany) => (await callOk<Settings>("get_company_settings", {}, admin)).data;
const ask = (tool: string, args: Record<string, unknown>, user: TestCompany, era: Era = ERAS[1]) => callTool(tool, args, { token: user.token, era, confirm: false });

/** Send a tools/call retry with requestState and inputResponses; a protocol refusal comes back as `error`. */
async function retry(
  tool: string,
  args: Record<string, unknown>,
  user: TestCompany,
  extra: { requestState?: string; inputResponses?: Record<string, unknown> },
): Promise<RpcReply<ToolReply["result"] & Record<string, unknown>>> {
  try {
    return await rpc("tools/call", { name: tool, arguments: args, ...extra }, { era: FORM_ERA, name: tool, token: user.token });
  } catch (error) {
    const body = /HTTP \d+: (.*)$/s.exec(error instanceof Error ? error.message : "")?.[1];
    if (!body) throw error;
    return JSON.parse(body);
  }
}

const accept = (word: string) => ({ [CONFIRM_INPUT_KEY]: { action: "accept", content: { [CONFIRM_INPUT_KEY]: word } } });

/** The requestState of an input_required reply (and the reply's form, as text). */
function stateOf(reply: RpcReply<Record<string, unknown>> | ToolReply): { requestState: string; form: string } {
  const result = reply.result as Record<string, unknown> | undefined;
  expect(result?.resultType, JSON.stringify(reply)).toBe("input_required");
  expect(typeof result?.requestState).toBe("string");
  return { requestState: result!.requestState as string, form: JSON.stringify(result!.inputRequests) };
}

/** Mint a confirmation for `user` with a TTL in the past: what a real one looks like 5 minutes later. */
async function staleState(user: Who, kind: "elicit" | "token", tool: string, args: Record<string, unknown>, word: string): Promise<string> {
  const key = String((env as unknown as Record<string, string | undefined>).CONFIRM_SECRET);
  const codec = createRequestStateCodec({ key, ttlSeconds: -1, bind: () => confirmationBinding(user) });
  return codec.mint({ k: kind, t: tool, d: await argumentsDigest(tool, args), w: word }, {} as never);
}

/** Change one character of a sealed value's MAC, keeping it base64url (so it still passes the input schema). */
function tamper(sealed: string): string {
  const last = sealed.at(-2) === "A" ? "B" : "A";
  return `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`;
}

const NOTHING_CHANGED = /Nothing (was|has been) (changed|done)/;

// ---------------------------------------------------------------------------

type Case = {
  tool: string;
  word: (setup: Setup) => string;
  setup: () => Promise<Setup>;
};
type Setup = { user: Who; args: Record<string, unknown>; state: () => Promise<unknown>; cleanup?: () => Promise<void> };

let products: string[] = [];

/** Each destructive tool, set up so that calling it would change something. */
const CASES: Case[] = [
  {
    tool: "update_company_settings",
    word: () => "UPDATE",
    setup: async () => {
      const user = await newAdmin();
      return { user, args: { currency: "USD" }, state: () => settingsOf(user) };
    },
  },
  {
    tool: "update_company_playbook",
    word: () => "REPLACE",
    setup: async () => {
      const user = await newAdmin();
      return {
        user,
        args: { productTerms: ["Cement is sold in 50 kg bags only"] },
        state: async () => (await rpc("skills/list", {}, { token: user.token })).result,
      };
    },
  },
  {
    tool: "clear_draft",
    word: () => "CLEAR",
    setup: async () => {
      const user = await newAdmin(true);
      if (products.length === 0) {
        products = await readAsOwner(user.orgId, async (q) =>
          (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 1")).map((p) => p.name),
        );
      }
      await callOk("add_to_draft", { product: products[0], quantity: 2 }, user);
      return { user, args: {}, state: async () => (await callOk("view_draft", {}, user)).data };
    },
  },
  {
    tool: "add_policy_document",
    word: (s) => String(s.args.documentId),
    setup: async () => {
      const user = await newAdmin();
      // Adding a NEW document needs no confirmation; replacing it does.
      const created = await callTool("add_policy_document", { documentId: "returns", text: "# Returns\n1. Returns within 7 days." }, { token: user.token, confirm: false });
      expect(created.result?.isError, textOf(created)).toBeFalsy();
      expect(confirmationTokenOf(created)).toBeUndefined();
      return {
        user,
        args: { documentId: "returns", text: "# Returns\n1. Returns within 30 days." },
        state: async () => textOf(await callTool("search_sales_policy", { question: "How long do customers have to return goods?" }, { token: user.token })),
      };
    },
  },
  {
    tool: "remove_member",
    word: (s) => String(s.args.email),
    setup: async () => {
      const user = await newAdmin();
      const email = `to-remove-${crypto.randomUUID()}@example.com`;
      const target = await connect({ email });
      await auth.api.addMember({ body: { userId: target.userId, role: "member", organizationId: user.orgId } });
      return { user, args: { email }, state: async () => textOf(await callTool("list_company_members", {}, { token: user.token })) };
    },
  },
  {
    tool: "cancel_sales_report",
    word: () => "CANCEL",
    setup: async () => {
      const user = await newAdmin(true);
      const introspector = await introspectWorkflow(env.SALES_REPORTS);
      const { reportId } = (await callOk<{ reportId: string }>("start_sales_report", { year: 2026 }, user)).data;
      const [instance] = await introspector.get();
      await instance!.waitForStepResult({ name: "save-report" });
      return {
        user,
        args: { reportId },
        state: async () => (await callOk<{ stage: string }>("get_report_status", { reportId }, user)).data.stage,
        cleanup: () => introspector.dispose(),
      };
    },
  },
];

beforeAll(() => {
  expect(CONFIRMATION_TTL_SECONDS).toBe(300);
});

describe.each(CASES)("$tool: confirmed before it changes anything", ({ tool, word, setup }) => {
  it("two-call fallback (both eras): first call changes nothing and returns a token; the same call with the token goes ahead", async () => {
    const s = await setup();
    try {
      const before = await s.state();
      for (const era of ERAS) {
        const first = await ask(tool, s.args, s.user, era);
        expect(first.result?.isError).toBe(true);
        expect(textOf(first)).toMatch(/^Confirmation needed\. Nothing has been done yet\./);
        expect(textOf(first)).toContain("confirmationToken");
        const meta = (first.result as { _meta?: Record<string, unknown> })._meta?.["stockroom/confirmation"];
        expect(meta).toMatchObject({ tool, expiresInSeconds: 300 });
        expect(confirmationTokenOf(first)).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      }
      expect(await s.state()).toEqual(before);

      const token = confirmationTokenOf(await ask(tool, s.args, s.user))!;
      const done = await callTool(tool, { ...s.args, confirmationToken: token }, { token: s.user.token, confirm: false });
      expect(done.result?.isError, textOf(done)).toBeFalsy();
      expect(await s.state()).not.toEqual(before);
    } finally {
      await s.cleanup?.();
    }
  }, 90_000);

  it("elicitation: asks with a one-field form naming the word, and goes ahead only when it's typed", async () => {
    const s = await setup();
    try {
      const before = await s.state();
      const first = await ask(tool, s.args, s.user, FORM_ERA);
      const { requestState, form } = stateOf(first);
      expect(form).toContain("elicitation/create");
      expect(form).toContain(`type ${word(s)}`);
      expect(form).toContain("Never type a password");
      expect(await s.state()).toEqual(before);

      // Case and surrounding spaces don't matter.
      const done = await retry(tool, s.args, s.user, { requestState, inputResponses: accept(`  ${word(s).toLowerCase()} `) });
      expect(done.error).toBeUndefined();
      expect(done.result?.isError, JSON.stringify(done)).toBeFalsy();
      expect(await s.state()).not.toEqual(before);
    } finally {
      await s.cleanup?.();
    }
  }, 90_000);
});

describe("elicitation refusals (update_company_settings)", () => {
  const args = { currency: "AED" };

  async function asked(admin: Who) {
    return stateOf(await ask("update_company_settings", args, admin, FORM_ERA)).requestState;
  }

  it("a wrong word, a decline, a cancel or no answer changes nothing", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const requestState = await asked(admin);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [accept("UPDATED"), /didn't match "UPDATE"/],
      [accept(""), /didn't match/],
      [{ [CONFIRM_INPUT_KEY]: { action: "decline" } }, /declined the confirmation/],
      [{ [CONFIRM_INPUT_KEY]: { action: "cancel" } }, /cancelled the confirmation/],
      [{ other: { action: "accept", content: { confirm: "UPDATE" } } }, /without an answer/],
    ];
    for (const [inputResponses, message] of cases) {
      const reply = await retry("update_company_settings", args, admin, { requestState, inputResponses });
      expect(reply.result?.isError, JSON.stringify(inputResponses)).toBe(true);
      expect(textOf(reply as ToolReply)).toMatch(message);
    }
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("a tampered or expired requestState is refused by the SDK hook (-32602) before the tool runs", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const requestState = await asked(admin);
    const stale = await staleState(admin, "elicit", "update_company_settings", args, "UPDATE");
    for (const state of [tamper(requestState), stale, "v1.not-a-state.at-all", `${requestState}x`]) {
      const reply = await retry("update_company_settings", args, admin, { requestState: state, inputResponses: accept("UPDATE") });
      expect(reply.error?.code, state).toBe(-32602);
      expect(reply.error?.message).toMatch(/Invalid or expired requestState/);
    }
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("a requestState replayed by another admin of the same company or another company's admin is refused (-32602)", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const requestState = await asked(admin);

    const colleague = await joined(admin, "admin");
    const outsider = await newAdmin();
    const outsiderBefore = await settingsOf(outsider);

    for (const [label, user] of [
      ["colleague", colleague],
      ["other company", outsider],
    ] as const) {
      const reply = await retry("update_company_settings", args, user, { requestState, inputResponses: accept("UPDATE") });
      expect(reply.error?.code, label).toBe(-32602);
    }
    expect(await settingsOf(admin)).toEqual(before);
    expect(await settingsOf(outsider)).toEqual(outsiderBefore);
  });

  it("the same admin in a second app can't use the first app's state (bound to the app, not only the person)", async () => {
    const email = `two-apps-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email });
    const appA = who({ token: first.accessToken, ...sharedTenant(String(claimsOf(first.accessToken).org_id ?? "")) });
    const otherAppId = await registerClient();
    const second = await connect({ email, existing: true, clientId: otherAppId });
    expect(String(claimsOf(second.accessToken).azp ?? claimsOf(second.accessToken).client_id)).toBe(otherAppId);

    const requestState = await asked(appA);
    const reply = await retry("update_company_settings", args, { ...appA, token: second.accessToken }, { requestState, inputResponses: accept("UPDATE") });
    expect(reply.error?.code).toBe(-32602);
  });

  it("changed arguments, another tool, a fallback token as the state, or answers without any state are refused", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const requestState = await asked(admin);

    const changed = await retry("update_company_settings", { currency: "EUR" }, admin, { requestState, inputResponses: accept("UPDATE") });
    expect(textOf(changed as ToolReply)).toMatch(/for a different set of arguments/);

    const otherTool = await retry("update_company_playbook", { productTerms: ["x"] }, admin, { requestState, inputResponses: accept("UPDATE") });
    expect(textOf(otherTool as ToolReply)).toMatch(/for a different tool/);

    const fallbackToken = confirmationTokenOf(await ask("update_company_settings", args, admin))!;
    const wrongKind = await retry("update_company_settings", args, admin, { requestState: fallbackToken, inputResponses: accept("UPDATE") });
    expect(textOf(wrongKind as ToolReply)).toMatch(/isn't a update_company_settings confirmation/);

    const noState = await retry("update_company_settings", args, admin, { inputResponses: accept("UPDATE") });
    expect(textOf(noState as ToolReply)).toMatch(/without its sealed state/);

    // And the elicitation state can't be passed off as a fallback token.
    const asToken = await callTool("update_company_settings", { ...args, confirmationToken: requestState }, { token: admin.token, confirm: false });
    expect(textOf(asToken)).toMatch(/isn't a confirmationToken/);

    expect(await settingsOf(admin)).toEqual(before);
  });
});

describe("two-call fallback refusals (update_company_settings)", () => {
  const args = { fiscalYearStart: 7 };

  it("a tampered, malformed or expired token is refused", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const token = confirmationTokenOf(await ask("update_company_settings", args, admin))!;
    const stale = await staleState(admin, "token", "update_company_settings", args, "UPDATE");
    for (const [bad, message] of [
      [tamper(token), /isn't a valid confirmationToken/],
      [token.replace(/^v1\.[A-Za-z0-9_-]{4}/, "v1.AAAA"), /isn't a valid confirmationToken/],
      [stale, /has expired \(they last 5 minutes\)/],
    ] as const) {
      const reply = await callTool("update_company_settings", { ...args, confirmationToken: bad }, { token: admin.token, confirm: false });
      expect(reply.result?.isError).toBe(true);
      expect(textOf(reply)).toMatch(message);
      expect(textOf(reply)).toMatch(NOTHING_CHANGED);
    }
    // Not even in the token's shape: refused by the input schema.
    const shape = await callTool("update_company_settings", { ...args, confirmationToken: "please-just-do-it" }, { token: admin.token, confirm: false });
    expect(shape.result?.isError).toBe(true);
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("a token replayed by another admin, another company or another app is refused as issued to someone else", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const token = confirmationTokenOf(await ask("update_company_settings", args, admin))!;
    const colleague = await joined(admin, "admin");
    const outsider = await newAdmin();
    const viaOtherApp = await joined(admin, "admin", await registerClient());

    for (const user of [colleague, outsider, viaOtherApp]) {
      const reply = await callTool("update_company_settings", { ...args, confirmationToken: token }, { token: user.token, confirm: false });
      expect(textOf(reply)).toMatch(/issued to another user, company or app/);
    }
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("a token for other arguments or another tool is refused", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const token = confirmationTokenOf(await ask("update_company_settings", args, admin))!;

    const changed = await callTool("update_company_settings", { fiscalYearStart: 1, confirmationToken: token }, { token: admin.token, confirm: false });
    expect(textOf(changed)).toMatch(/for a different set of arguments/);
    const added = await callTool("update_company_settings", { ...args, currency: "USD", confirmationToken: token }, { token: admin.token, confirm: false });
    expect(textOf(added)).toMatch(/for a different set of arguments/);
    const otherTool = await callTool("update_company_playbook", { productTerms: ["x"], confirmationToken: token }, { token: admin.token, confirm: false });
    expect(textOf(otherTool)).toMatch(/for a different tool/);
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("the same arguments in a different key order still match (canonical digest)", async () => {
    const admin = await newAdmin();
    const two = { currency: "USD", fiscalYearStart: 4 };
    const token = confirmationTokenOf(await ask("update_company_settings", two, admin))!;
    const done = await callTool("update_company_settings", { fiscalYearStart: 4, currency: "USD", confirmationToken: token }, { token: admin.token, confirm: false });
    expect(done.result?.isError, textOf(done)).toBeFalsy();
    expect(await settingsOf(admin)).toMatchObject({ currency: "USD", fiscalYearStart: 4 });
  });
});

describe("who is asked, and what is checked again on the second call", () => {
  it("a member is refused by role and never shown a confirmation", async () => {
    const admin = await newAdmin();
    const member = await joined(admin, "member");
    for (const era of [ERAS[1], FORM_ERA]) {
      const reply = await ask("update_company_settings", { currency: "USD" }, member, era);
      expect(reply.result?.isError).toBe(true);
      expect(textOf(reply)).toMatch(/^403 Forbidden: only admins/);
      expect(confirmationTokenOf(reply)).toBeUndefined();
      expect((reply.result as Record<string, unknown>).resultType).not.toBe("input_required");
    }
  });

  it("an admin demoted between the two calls is refused on the second, with a valid token", async () => {
    const admin = await newAdmin();
    const colleague = await joined(admin, "admin");
    const before = await settingsOf(admin);
    const token = confirmationTokenOf(await ask("update_company_settings", { currency: "USD" }, colleague))!;
    expect(token).toBeDefined();

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(admin.orgId, colleague.userId).run();
    const reply = await callTool("update_company_settings", { currency: "USD", confirmationToken: token }, { token: colleague.token, confirm: false });
    expect(textOf(reply)).toMatch(/^403 Forbidden: only admins/);
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("an admin removed between the elicitation and the answer can't finish it", async () => {
    const admin = await newAdmin();
    const colleague = await joined(admin, "admin");
    const before = await settingsOf(admin);
    const { requestState } = stateOf(await ask("update_company_settings", { currency: "USD" }, colleague, FORM_ERA));

    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(admin.orgId, colleague.userId).run();
    let refused: boolean;
    try {
      const reply = await retry("update_company_settings", { currency: "USD" }, colleague, { requestState, inputResponses: accept("UPDATE") });
      refused = reply.error !== undefined || reply.result?.isError === true;
    } catch {
      refused = true; // the transport refused the token outright (401/403)
    }
    expect(refused).toBe(true);
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("without a usable CONFIRM_SECRET every destructive tool refuses (fail closed) and nothing changes", async () => {
    const admin = await newAdmin();
    const before = await settingsOf(admin);
    const vars = env as unknown as Record<string, string | undefined>;
    const saved = vars.CONFIRM_SECRET;
    try {
      for (const value of [undefined, "short"]) {
        vars.CONFIRM_SECRET = value;
        for (const era of [ERAS[1], FORM_ERA]) {
          const reply = await ask("update_company_settings", { currency: "USD" }, admin, era);
          expect(reply.result?.isError).toBe(true);
          expect(textOf(reply)).toMatch(/isn't set up to ask for it \(its CONFIRM_SECRET is missing\)/);
          expect(confirmationTokenOf(reply)).toBeUndefined();
        }
      }
    } finally {
      vars.CONFIRM_SECRET = saved;
    }
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("a confirmation never asks for a secret and never echoes the token into structured content", async () => {
    const admin = await newAdmin();
    const first = await ask("update_company_settings", { currency: "USD" }, admin);
    expect(first.result?.structuredContent).toBeUndefined();
    const { form } = stateOf(await ask("update_company_settings", { currency: "USD" }, admin, FORM_ERA));
    const schema = JSON.parse(form)[CONFIRM_INPUT_KEY].params.requestedSchema;
    expect(Object.keys(schema.properties)).toEqual([CONFIRM_INPUT_KEY]);
    expect(schema.properties[CONFIRM_INPUT_KEY]).toMatchObject({ type: "string", maxLength: 200 });
    expect(form).not.toMatch(/password"|"format":"(email|uri)"/);
  });
});
