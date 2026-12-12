// Step 15: everything a webhook delivery does on the network, in one file.
//
//   checkCallbackUrl   is this URL safe to POST to? https only, port 443, no
//                      credentials, and a host whose EVERY address is on the
//                      public internet. Run at subscribe time AND before every
//                      delivery, because DNS can change in between (rebinding).
//   sign               the Standard Webhooks signature the extension requires.
//   post               one POST: no redirects followed, a timeout, a bounded
//                      read of the answer, and a failure category, never the
//                      endpoint's own words (they could be an oracle for an
//                      attacker-chosen URL).
//   verifyEndpoint     the anti-flooding handshake: before anything is
//                      delivered to a URL, it must echo a one-time challenge.
//
// We check addresses ourselves instead of relying on the platform to refuse
// internal ones (README prompt 4). One limit remains: a Worker's fetch()
// resolves the name again itself, so we can't pin the connection to the
// address we checked. Re-checking right before each POST keeps that window to
// milliseconds; BUILD-NOTES.md records it.

import { env } from "cloudflare:workers";

/** Why a delivery failed: the extension's categories, nothing more. */
export type WebhookErrorCategory = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

const TIMEOUT_MS = 10_000;
/** We read at most this much of an endpoint's answer (only a challenge echo matters). */
const MAX_ANSWER_BYTES = 4_096;

// ---------------------------------------------------------------- addresses

/** A resolver: the A and AAAA addresses of a host name. Injectable for tests. */
export type Resolver = (host: string) => Promise<string[]>;

/** Resolve through Cloudflare's DNS-over-HTTPS JSON API (no Node dns module in a Worker). */
export const resolveWithDoh: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"] as const) {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`;
    const response = await fetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
    // Only address records: a CNAME's target is followed by the resolver, and its
    // final A/AAAA records are in the same answer.
    for (const answer of body.Answer ?? []) if (answer.type === 1 || answer.type === 28) addresses.push(answer.data);
  }
  return addresses;
};

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

/** IPv4 ranges that are not globally routable (IANA special-purpose registry). */
const V4_BLOCKED: Array<[number[], number]> = [
  [[0, 0, 0, 0], 8], // "this network"
  [[10, 0, 0, 0], 8], // private
  [[100, 64, 0, 0], 10], // carrier-grade NAT
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link-local (cloud metadata lives here)
  [[172, 16, 0, 0], 12], // private
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // documentation
  [[192, 88, 99, 0], 24], // 6to4 relay
  [[192, 168, 0, 0], 16], // private
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // documentation
  [[203, 0, 113, 0], 24], // documentation
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4], // reserved, and 255.255.255.255
];

function v4Blocked(parts: number[]): boolean {
  const value = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  return V4_BLOCKED.some(([base, bits]) => {
    const baseValue = ((base[0]! << 24) | (base[1]! << 16) | (base[2]! << 8) | base[3]!) >>> 0;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (baseValue & mask);
  });
}

/** An IPv6 address as eight 16-bit groups, or null if it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  if (text.includes("%")) return null; // zone IDs are local by definition
  // A trailing dotted IPv4 part (::ffff:1.2.3.4) becomes two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = ipv4Parts(dotted[2]!);
    if (!v4) return null;
    text = `${dotted[1]}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function v6Blocked(groups: number[]): boolean {
  const [a, b] = [groups[0]!, groups[1]!];
  // IPv4-mapped (::ffff:a.b.c.d): judge the IPv4 address inside it.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return v4Blocked([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff]);
  }
  // Only global unicast (2000::/3) is allowed at all...
  if ((a & 0xe000) !== 0x2000) return true;
  // ...minus its special-purpose parts.
  if (a === 0x2001 && b < 0x0200) return true; // 2001::/23 IETF protocol assignments (Teredo, benchmarking, ...)
  if (a === 0x2001 && b === 0x0db8) return true; // 2001:db8::/32 documentation
  if (a === 0x2002) return true; // 2002::/16 6to4
  if (a === 0x3fff && b < 0x1000) return true; // 3fff::/20 documentation
  return false;
}

/** True if this literal address is on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const v4 = ipv4Parts(ip);
  if (v4) return !v4Blocked(v4);
  const v6 = ipv6Groups(ip.replace(/^\[|\]$/g, ""));
  if (v6) return !v6Blocked(v6);
  return false; // not an address we understand: refuse
}

/** Host names that never point at the public internet. */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|localdomain)$/;

/**
 * The result of a check. `retryable` says whether the same URL might pass
 * later: only a DNS lookup that failed (a resolver timeout or 5xx) is; a URL
 * that is malformed, local or private stays refused.
 */
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string; retryable: boolean };

const refused = (reason: string): UrlCheck => ({ ok: false, reason, retryable: false });

/**
 * One spelling per endpoint: the URL parser already lowercases the host and
 * drops a default :443; on top of that, a host's trailing dots are removed
 * ("example.com." is the same name) and the #fragment, which is never sent,
 * is dropped. Subscription ids are derived from this form, so the same
 * endpoint written two ways is one subscription. Null if it isn't a URL.
 */
export function canonicalUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const bare = url.hostname.replace(/\.+$/, "");
  if (bare !== url.hostname) {
    if (bare === "") return null;
    url.hostname = bare;
  }
  url.hash = "";
  return url;
}

/** This server's own host name (from BETTER_AUTH_URL): never a callback, or the server would POST to itself. */
function ownHostFromEnv(): string | undefined {
  try {
    return new URL(env.BETTER_AUTH_URL).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Can we deliver to this URL? Returns the reason in words if not. The
 * resolver is called for host names (not for literal addresses). `ownHost`
 * defaults to this server's host, from BETTER_AUTH_URL.
 */
export async function checkCallbackUrl(
  raw: string,
  resolve: Resolver = resolveWithDoh,
  { ownHost = ownHostFromEnv() }: { ownHost?: string } = {},
): Promise<UrlCheck> {
  const url = canonicalUrl(raw);
  if (!url) return refused("it isn't a valid URL");
  if (url.protocol !== "https:") return refused("it must use https://");
  if (url.username || url.password) return refused("it must not contain a user name or password");
  if (url.port !== "" && url.port !== "443") return refused("it must use the standard https port (443)");
  if (raw.length > 2_000) return refused("it is too long (at most 2,000 characters)");

  // canonicalUrl removed any trailing dot, so "localhost." can't slip past LOCAL_NAME's $.
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || ipv4Parts(host)) {
    return isPublicAddress(host) ? { ok: true, url } : refused("its address is private, local or reserved");
  }
  if (!host.includes(".") || LOCAL_NAME.test(host)) return refused("its host name is local, not a public internet name");
  // Our own host is public, but a callback to it would make the server POST to itself.
  if (ownHost && host === ownHost.toLowerCase().replace(/\.+$/, "")) return refused("it is this server's own address");

  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    // The resolver itself failed (a timeout or its 5xx): the name may well be
    // fine, so a delivery should retry instead of dropping the event.
    return { ok: false, reason: "its host name could not be looked up", retryable: true };
  }
  if (addresses.length === 0) return refused("its host name has no address");
  // EVERY address must be public: a name with one public and one private
  // address could otherwise be used to reach the private one.
  if (!addresses.every(isPublicAddress)) return refused("its host name points at a private, local or reserved address");
  return { ok: true, url };
}

// ---------------------------------------------------------------- signing

/** A Standard Webhooks secret: "whsec_" + base64 of 24 to 64 random bytes. */
export const SECRET = /^whsec_([A-Za-z0-9+/]{32,86}={0,2})$/;

/** The secret's raw bytes, or null if it isn't a valid Standard Webhooks secret. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = SECRET.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** "v1," + base64(HMAC-SHA256(secret, id + "." + timestamp + "." + body)). */
export async function sign(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("not a Standard Webhooks secret");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

/** A webhook-id: high-entropy, header-safe, never derived from the eventId. */
export function newWebhookId(kind?: "verification" | "terminated" | "gap"): string {
  const random = crypto.randomUUID().replaceAll("-", "");
  return kind ? `msg_${kind}_${random}` : `msg_${random}`;
}

// ---------------------------------------------------------------- posting

export type PostResult = { ok: true; status: number; answer: string } | { ok: false; category: WebhookErrorCategory; retry: boolean };

/**
 * POST one signed body to a URL that checkCallbackUrl has just passed. The
 * timestamp and signature are made fresh on every attempt (the extension
 * requires it); the webhook-id stays the same across retries of one message.
 */
export async function post(
  url: URL,
  { secrets, webhookId, subscriptionId, body }: { secrets: string[]; webhookId: string; subscriptionId: string; body: string },
): Promise<PostResult> {
  const timestamp = Math.floor(Date.now() / 1000);
  // During a secret rotation, one signature per secret, space-separated: the receiver accepts any that verifies.
  const signatures = (await Promise.all(secrets.map((secret) => sign(secret, webhookId, timestamp, body)))).join(" ");
  try {
    const response = await fetch(url, {
      method: "POST",
      // Never follow a redirect: it could point anywhere, including inside a network.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signatures,
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
    const status = response.status;
    // Reading the answer is inside the try too: an endpoint can send its
    // headers at once and then stall (or drop) mid-body until the timeout.
    if (status >= 200 && status < 300) return { ok: true, status, answer: await readAnswer(response) };
    await response.body?.cancel();
    return refusal(status);
  } catch (error) {
    return { ok: false, category: failureCategory(error), retry: true };
  }
}

/**
 * A non-2xx answer. Only an answer that can change by itself is retried: a
 * 5xx, 408 Request Timeout and 429 Too Many Requests. A redirect (counted as
 * a 4xx, never followed) and any other 4xx, 413 included (the extension says
 * never retry a 413), would only be refused again the same way.
 */
function refusal(status: number): PostResult {
  if (status >= 500) return { ok: false, category: "http_5xx", retry: true };
  return { ok: false, category: "http_4xx", retry: status === 408 || status === 429 };
}

/** The category of a thrown fetch error: by its name and words, which never leave this function. */
function failureCategory(error: unknown): WebhookErrorCategory {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const words = [error, error instanceof Error ? error.cause : undefined]
    .map((e) => (e instanceof Error ? `${e.name} ${e.message}` : String(e ?? "")))
    .join(" ");
  if (/\b(tls|ssl|certificate|handshake)\b/i.test(words)) return "tls_error";
  return "connection_refused";
}

async function readAnswer(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_ANSWER_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(Math.min(size, MAX_ANSWER_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder().decode(bytes);
}

/** Compare two strings in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * The verification handshake: POST a signed one-time challenge, and accept
 * the endpoint only if its 2xx answer echoes it ({"challenge": "<nonce>"}).
 * This stops anyone subscribing somebody else's URL to a flood of POSTs.
 */
export async function verifyEndpoint(
  url: URL,
  { secret, subscriptionId }: { secret: string; subscriptionId: string },
): Promise<{ ok: true } | { ok: false; category: WebhookErrorCategory }> {
  const challenge = crypto.randomUUID();
  const result = await post(url, {
    secrets: [secret],
    subscriptionId,
    webhookId: newWebhookId("verification"),
    body: JSON.stringify({ type: "verification", challenge }),
  });
  if (!result.ok) return { ok: false, category: result.category };
  try {
    const echoed = (JSON.parse(result.answer) as { challenge?: unknown }).challenge;
    if (typeof echoed === "string" && sameText(echoed, challenge)) return { ok: true };
  } catch {
    // not JSON: falls through to challenge_failed
  }
  return { ok: false, category: "challenge_failed" };
}
