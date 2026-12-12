import { env } from "cloudflare:workers";
import {
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireStrongSecret } from "../auth/secret";
import { clientSupportsFormElicitation, clientSupportsUrlElicitation } from "../tasks/protocol";
import type { TenantContext } from "../tenant/context";
import { type ToolError, toolError } from "../tools/errors";
import { log } from "../observability/log";

// Step 16: confirm destructive or irreversible tool calls with the user.
//
// The server is stateless, so it keeps nothing between the call that asks and
// the call that confirms. Whatever the second call needs comes back FROM THE
// CLIENT, which makes it attacker-controlled input. So it is sealed: signed
// with an HMAC key only this Worker holds (the CONFIRM_SECRET secret), by the
// MCP SDK's createRequestStateCodec, which also adds the expiry and checks
// both in constant time.
//
// What a confirmation is bound to, and where each binding lives:
//
//   company + user + app   bind(): mixed into the HMAC as a tag, so state
//                          minted for one caller fails for any other caller
//                          (the codec answers 'bind'). The values come from
//                          THIS request's verified token, never from the
//                          state or the arguments.
//   expiry                 the codec's exp: CONFIRMATION_TTL_SECONDS after it
//                          was minted ('expired').
//   tool + arguments       the signed payload: the tool's name and a SHA-256
//                          digest of its arguments in canonical form. Checked
//                          here, so the same state can't confirm another tool
//                          or the same tool with different arguments.
//   the kind of round      the payload's k: "elicit" for requestState, "token"
//                          for the fallback token, so neither can be swapped
//                          in for the other.
//
// The codec signs but doesn't encrypt: the client can read the payload. It
// holds only the tool name, the argument digest and the word to type: nothing
// the client didn't send or wasn't shown.
//
// Two ways to confirm, picked by what THIS request says the client can do:
//
//  1. Form elicitation (protocol 2026-07-28, client declared elicitation.form):
//     the first call returns input_required with a form that says exactly what
//     will happen and asks the user to type a word; the client asks the user
//     and retries the call with their answer and the sealed requestState.
//  2. Two calls (any other client): the first call does nothing and returns a
//     summary plus a sealed confirmationToken; the model shows the summary to
//     the user and, only if they agree, repeats the call with the token.
//
// Never ask for a password, token or payment details in a form: the only
// field is the confirmation word.

/** How long a confirmation stays valid: long enough to read and answer, short enough not to linger. */
export const CONFIRMATION_TTL_SECONDS = 300;

/** The key the confirmation form's answer comes back under. */
export const CONFIRM_INPUT_KEY = "confirm";

/** What the sealed state carries. Readable by the client; integrity-protected by the HMAC. */
const payloadSchema = z.object({
  /** Which round minted it: the elicitation's requestState, or the two-call fallback's token. */
  k: z.enum(["elicit", "token"]),
  /** The tool it confirms. */
  t: z.string(),
  /** SHA-256 of the tool's arguments in canonical form (argumentsDigest). */
  d: z.string(),
  /** The word the user must type (elicitation only). */
  w: z.string(),
});
export type ConfirmationPayload = z.infer<typeof payloadSchema>;

/** The confirmation form: one short text field, never a secret. */
const confirmFormSchema = z.object({
  [CONFIRM_INPUT_KEY]: z.string().max(200),
});

/**
 * The bind value: the company, user and app of THIS request, from the verified
 * token. NUL-separated, because none of them can contain a NUL. The codec
 * never puts it on the wire: it HMACs it into a short tag.
 */
export function confirmationBinding(tenant: Pick<TenantContext, "orgId" | "userId" | "clientId">): string {
  return `stockroom.confirm.v1\0${tenant.orgId}\0${tenant.userId}\0${tenant.clientId}`;
}

/**
 * This request's codec, or null when CONFIRM_SECRET is missing or weak (then
 * every destructive tool refuses to act: fail closed).
 */
export function confirmationCodec(tenant: Pick<TenantContext, "orgId" | "userId" | "clientId">): RequestStateCodec<ConfirmationPayload> | null {
  let key: string;
  try {
    key = requireStrongSecret((env as unknown as Record<string, string | undefined>).CONFIRM_SECRET, "CONFIRM_SECRET");
  } catch (error) {
    log.error({ event: "confirm_secret_unusable", reason: error instanceof Error ? error.message : "unknown" });
    return null;
  }
  // The bind closes over THIS request's tenant (resolved from the verified
  // token before MCP ran), so it is the same at mint and at verify for the
  // same caller, and different for anyone else.
  const binding = confirmationBinding(tenant);
  return createRequestStateCodec<ConfirmationPayload>({ key, ttlSeconds: CONFIRMATION_TTL_SECONDS, bind: () => binding });
}

/**
 * The SDK's requestState hook for this request's server: every echoed
 * requestState is verified (MAC, expiry, caller) before any handler sees it;
 * a failure is answered with -32602 "Invalid or expired requestState".
 */
export function requestStateVerifier(tenant: TenantContext) {
  return async (state: string, ctx: ServerContext): Promise<ConfirmationPayload> => {
    const codec = confirmationCodec(tenant);
    if (!codec) throw new Error("unconfigured");
    return payloadSchema.parse(await codec.verify(state, ctx));
  };
}

/** JSON with object keys sorted at every level, so the same arguments always give the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 (base64url) of the tool name and its arguments, without the confirmation token itself. */
export async function argumentsDigest(tool: string, args: Record<string, unknown>): Promise<string> {
  const { confirmationToken: _ignored, ...rest } = args;
  const bytes = new TextEncoder().encode(`${tool}\0${canonicalJson(rest)}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...hash)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The optional argument every confirmed tool adds to its input schema (the two-call fallback). */
export const confirmationTokenField = z
  .string()
  .min(1)
  .max(2_000)
  .regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "A confirmationToken is the exact value an earlier call to this tool returned.")
  .optional()
  .describe(
    "Leave this out on the first call. If that call answers 'Confirmation needed' with a confirmationToken, show the user " +
      "what it says and, only if they agree, call again with the same arguments plus this token.",
  );

export type ConfirmationRequest = {
  tool: string;
  /** The tool's parsed arguments (confirmationToken included or not: it is left out of the digest). */
  args: Record<string, unknown>;
  /** Exactly what will happen, naming the target, and whether it can be undone, in one or two sentences. */
  action: string;
  /** The word or value the user types to confirm (case and surrounding spaces are ignored). */
  word: string;
};

/** Why a confirmation was refused, as the logs record it (never the state itself). */
type RefusalReason = "missing_state" | "wrong_kind" | "changed" | "declined" | "mismatch" | "no_answer" | "token_expired" | "token_other_caller" | "token_invalid" | "unconfigured";

function refused(tenant: TenantContext, tool: string, reason: RefusalReason, text: string): { ok: false; result: ToolError } {
  log.warn({ event: "confirmation_refused", tool, reason, orgId: tenant.orgId, requestId: tenant.requestId });
  return { ok: false, result: toolError(text) };
}

const normalise = (text: string) => text.trim().toLowerCase();

/**
 * Ask for, or check, the user's confirmation of one destructive call.
 *
 * Returns { ok: true } when this call carries a valid confirmation for exactly
 * these arguments; otherwise { ok: false, result } with what to return
 * instead: the input_required form, the fallback's "confirmation needed"
 * answer, or a refusal. Call it AFTER the role check and input validation
 * (so nobody is asked to confirm something they may not do, or that would
 * fail anyway) and right BEFORE the change.
 */
export async function confirmDestructive(
  ctx: ServerContext,
  tenant: TenantContext,
  request: ConfirmationRequest,
): Promise<{ ok: true } | { ok: false; result: ToolError | InputRequiredResult }> {
  const { tool, args, action, word } = request;
  const codec = confirmationCodec(tenant);
  if (!codec) {
    return refused(
      tenant,
      tool,
      "unconfigured",
      `${tool} needs the user's confirmation, and this server isn't set up to ask for it (its CONFIRM_SECRET is missing). ` +
        "Nothing was changed. Tell the user to ask whoever runs this server to set CONFIRM_SECRET.",
    );
  }
  const digest = await argumentsDigest(tool, args);
  const again = "Nothing was changed. Call the tool again without confirmationToken to start a new confirmation.";

  // 1. A retry after the confirmation form. The SDK has already verified the
  //    state's MAC, expiry and caller (requestStateVerifier); a failure there
  //    never reaches this handler.
  const state = ctx.mcpReq.requestState<unknown>();
  const answers = ctx.mcpReq.inputResponses ?? {};
  if (state !== undefined) {
    const payload = payloadSchema.safeParse(state);
    if (!payload.success || payload.data.k !== "elicit") {
      return refused(tenant, tool, "wrong_kind", `That confirmation state isn't a ${tool} confirmation. ${again}`);
    }
    if (payload.data.t !== tool || payload.data.d !== digest) {
      return refused(tenant, tool, "changed", `The confirmation was for a different ${payload.data.t === tool ? "set of arguments" : "tool"}. ${again}`);
    }
    const answer = inputResponse(answers, CONFIRM_INPUT_KEY);
    if (answer.kind !== "elicit") {
      return refused(tenant, tool, "no_answer", `The confirmation form came back without an answer. ${again}`);
    }
    if (answer.action !== "accept") {
      return refused(tenant, tool, "declined", `The user ${answer.action === "decline" ? "declined" : "cancelled"} the confirmation. Nothing was changed.`);
    }
    const typed = confirmFormSchema.safeParse(answer.content);
    if (!typed.success || normalise(typed.data[CONFIRM_INPUT_KEY]) !== normalise(payload.data.w)) {
      return refused(tenant, tool, "mismatch", `What the user typed didn't match "${payload.data.w}", so nothing was changed. Ask them whether they still want to go ahead.`);
    }
    return { ok: true };
  }
  // Answers with no state: something skipped the first round, or stripped the state.
  if (Object.keys(answers).length > 0) {
    return refused(tenant, tool, "missing_state", `The confirmation came back without its sealed state, so it can't be checked. ${again}`);
  }

  // 2. The two-call fallback's second call.
  const token = args.confirmationToken;
  if (typeof token === "string") {
    let payload: ConfirmationPayload;
    try {
      payload = payloadSchema.parse(await codec.verify(token, ctx));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "expired") return refused(tenant, tool, "token_expired", `That confirmationToken has expired (they last ${CONFIRMATION_TTL_SECONDS / 60} minutes). ${again}`);
      if (code === "bind") return refused(tenant, tool, "token_other_caller", `That confirmationToken was issued to another user, company or app, so it can't be used here. ${again}`);
      return refused(tenant, tool, "token_invalid", `That isn't a valid confirmationToken. ${again}`);
    }
    if (payload.k !== "token") return refused(tenant, tool, "wrong_kind", `That isn't a confirmationToken. ${again}`);
    if (payload.t !== tool || payload.d !== digest) {
      return refused(tenant, tool, "changed", `That confirmationToken was issued for a different ${payload.t === tool ? "set of arguments" : "tool"}. ${again}`);
    }
    return { ok: true };
  }

  // 3. The first call: ask.
  if (clientSupportsFormElicitation(ctx)) {
    const requestState = await codec.mint({ k: "elicit", t: tool, d: digest, w: word }, ctx);
    log.info({ event: "confirmation_requested", tool, via: "elicitation", orgId: tenant.orgId, requestId: tenant.requestId });
    return {
      ok: false,
      result: inputRequired({
        inputRequests: {
          [CONFIRM_INPUT_KEY]: inputRequired.elicit({
            message: `${action} To confirm, type ${word} below.`,
            requestedSchema: {
              type: "object",
              properties: {
                [CONFIRM_INPUT_KEY]: {
                  type: "string",
                  title: `Type ${word} to confirm`,
                  description: "Only the confirmation word. Never type a password, token or payment details here.",
                  maxLength: 200,
                },
              },
              required: [CONFIRM_INPUT_KEY],
            },
          }),
        },
        requestState,
      }),
    };
  }

  const confirmationToken = await codec.mint({ k: "token", t: tool, d: digest, w: word }, ctx);
  log.info({ event: "confirmation_requested", tool, via: "token", orgId: tenant.orgId, requestId: tenant.requestId });
  return {
    ok: false,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Confirmation needed. Nothing has been done yet. ${action} ` +
            "Show the user exactly what will happen and ask them to confirm. Only if they clearly agree, call " +
            `${tool} again with the same arguments plus confirmationToken: "${confirmationToken}". ` +
            `It is valid only for this user, this app and these exact arguments, and expires in ${CONFIRMATION_TTL_SECONDS / 60} minutes.`,
        },
      ],
      _meta: { "stockroom/confirmation": { tool, confirmationToken, expiresInSeconds: CONFIRMATION_TTL_SECONDS } },
    },
  };
}

// ---------------------------------------------------------------- step 20: opening a URL (payment)

/**
 * Step 20: send the user to a page outside the chat, such as Stripe Checkout,
 * through URL-mode elicitation (the 2026-07-28 multi-round-trip flow). Payment
 * details are typed only on that page, never in a form, a widget or the chat.
 *
 * Like a confirmation, the round is sealed: the requestState carries the tool
 * and a digest of its arguments (k "elicit", word "url"), is bound to this
 * company, user and app, and expires. On the retry the answer only says
 * whether the user opened the page (accept), declined or cancelled: it is
 * NEVER proof of payment. The plan changes only when Stripe's signed webhook
 * says so.
 *
 * Returns:
 *  - { kind: "ask", result }      the input_required result to return now;
 *  - { kind: "answered", action } the retry, with the user's answer;
 *  - { kind: "unsupported" }      the client can't open URLs: use the plain link;
 *  - { kind: "refused", result }  a state for another tool or other arguments.
 */
export async function askToOpenUrl(
  ctx: ServerContext,
  tenant: TenantContext,
  request: { tool: string; args: Record<string, unknown>; key: string; message: string; url: string },
): Promise<
  | { kind: "ask"; result: InputRequiredResult }
  | { kind: "answered"; action: "accept" | "decline" | "cancel" }
  | { kind: "unsupported" }
  | { kind: "refused"; result: ToolError }
> {
  const { tool, args, key, message, url } = request;
  const codec = confirmationCodec(tenant);
  if (!codec) return { kind: "unsupported" };
  const digest = await argumentsDigest(tool, args);

  const state = ctx.mcpReq.requestState<unknown>();
  if (state !== undefined) {
    const payload = payloadSchema.safeParse(state);
    if (!payload.success || payload.data.k !== "elicit" || payload.data.w !== "url" || payload.data.t !== tool || payload.data.d !== digest) {
      log.warn({ event: "url_elicitation_refused", tool, orgId: tenant.orgId, requestId: tenant.requestId });
      return { kind: "refused", result: toolError(`That state wasn't issued for this ${tool} call. Nothing was changed. Call ${tool} again to start over.`) };
    }
    const answer = inputResponse(ctx.mcpReq.inputResponses ?? {}, key);
    if (answer.kind !== "elicit") return { kind: "answered", action: "cancel" };
    return { kind: "answered", action: answer.action === "accept" ? "accept" : answer.action === "decline" ? "decline" : "cancel" };
  }

  if (!clientSupportsUrlElicitation(ctx)) return { kind: "unsupported" };
  const requestState = await codec.mint({ k: "elicit", t: tool, d: digest, w: "url" }, ctx);
  log.info({ event: "url_elicitation_requested", tool, orgId: tenant.orgId, requestId: tenant.requestId });
  return {
    kind: "ask",
    result: inputRequired({ inputRequests: { [key]: inputRequired.elicitUrl({ message, url }) }, requestState }),
  };
}

// ---------------------------------------------------------------- step 20: sealed billing links

/**
 * A link that starts Stripe Checkout (or opens the billing portal) for ONE
 * company, ONE admin and ONE plan, for a short time. The tool that makes it
 * has checked the caller; the link is opened in a browser, outside the chat,
 * where there is no access token, so everything the endpoint needs to re-check
 * travels sealed in the link: the company and user from THIS request's
 * verified token, the plan and an expiry. src/billing/routes.ts re-checks the
 * user's current role in D1 before it creates anything at Stripe.
 */
export const billingLinkSchema = z.strictObject({
  p: z.enum(["checkout", "portal"]),
  o: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  u: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  plan: z.enum(["pro", "team"]).optional(),
  exp: z.number().int(),
});
export type BillingLink = z.infer<typeof billingLinkSchema>;

/** How long a billing link works: long enough to click, short enough that a copied link soon stops working. */
export const BILLING_LINK_TTL_SECONDS = 30 * 60;

const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string): Uint8Array => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** An HMAC key for billing links, derived from CONFIRM_SECRET with its own label, so a link can never pass as a confirmation. */
async function billingLinkKey(): Promise<CryptoKey | null> {
  let secret: string;
  try {
    secret = requireStrongSecret((env as unknown as Record<string, string | undefined>).CONFIRM_SECRET, "CONFIRM_SECRET");
  } catch {
    return null;
  }
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`stockroom.billing-link.v1\0${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Seal a billing link's payload. Null when CONFIRM_SECRET is missing (then no link is offered). */
export async function sealBillingLink(link: Omit<BillingLink, "exp">, now = Date.now()): Promise<string | null> {
  const key = await billingLinkKey();
  if (!key) return null;
  const body = b64url(new TextEncoder().encode(JSON.stringify({ ...link, exp: Math.floor(now / 1000) + BILLING_LINK_TTL_SECONDS })));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `${body}.${b64url(mac)}`;
}

/** Open a sealed billing link: its payload, or why it can't be used. */
export async function openBillingLink(token: string | null, now = Date.now()): Promise<{ ok: true; link: BillingLink } | { ok: false; reason: "missing" | "invalid" | "expired" }> {
  if (!token || token.length > 1_000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return { ok: false, reason: token ? "invalid" : "missing" };
  const key = await billingLinkKey();
  if (!key) return { ok: false, reason: "invalid" };
  const [body, mac] = token.split(".") as [string, string];
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", key, fromB64url(mac), new TextEncoder().encode(body));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "invalid" };
  let parsed: ReturnType<typeof billingLinkSchema.safeParse>;
  try {
    parsed = billingLinkSchema.safeParse(JSON.parse(new TextDecoder().decode(fromB64url(body))));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!parsed.success) return { ok: false, reason: "invalid" };
  if (parsed.data.exp * 1000 < now) return { ok: false, reason: "expired" };
  return { ok: true, link: parsed.data };
}
