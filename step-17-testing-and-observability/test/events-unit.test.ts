import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  EVENT_NAMES,
  ORDER_CREATED,
  PAYLOADS,
  RECEIVERS,
  THRESHOLD_REACHED,
  decodeCursor,
  encodeCursor,
  isEventName,
  noArguments,
} from "../src/events/catalog";
import { deliverMessageSchema } from "../src/events/messages";
import { canonicalUrl, checkCallbackUrl, isPublicAddress, newWebhookId, post, secretBytes, sign, verifyEndpoint } from "../src/events/webhook";

// Step 15, unit tests: the parts of the Events extension that need no
// database. The event catalog (names, payload schemas, cursors), everything
// webhook.ts does on the network (address checks, Standard Webhooks signing,
// one POST, the verification handshake) and the queue message's schema.
// The network is a stub, so each case controls exactly what an endpoint
// (or DNS) answers. The tests through /mcp are in test/events.test.ts.

/** A valid Standard Webhooks secret of `bytes` random bytes. */
function secretOf(bytes = 32): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))}`;
}

/** Verify a webhook-signature header independently of src/ (the receiver's side of Standard Webhooks). */
async function verifies(secret: string, id: string, timestamp: string, body: string, header: string): Promise<boolean> {
  const raw = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const part of header.split(" ")) {
    const [version, mac] = part.split(",");
    if (version !== "v1" || !mac) continue;
    const bytes = Uint8Array.from(atob(mac), (c) => c.charCodeAt(0));
    if (await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(`${id}.${timestamp}.${body}`))) return true;
  }
  return false;
}

type Sent = { url: string; init: RequestInit; headers: Headers; body: string };

/** Replace the network: every fetch is recorded and answered by `respond`. */
function stubNetwork(respond: (url: string, body: string) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init = {}) => {
      const url = input instanceof Request ? input.url : input.toString();
      const body = typeof init.body === "string" ? init.body : "";
      sent.push({ url, init, headers: new Headers(init.headers), body });
      return respond(url, body);
    }),
  );
  return sent;
}

afterEach(() => vi.unstubAllGlobals());

describe("the event catalog", () => {
  it("has exactly the two events, and both roles may receive both", () => {
    expect(EVENT_NAMES).toEqual(["order.created", "sales.threshold_reached"]);
    expect(isEventName("order.created")).toBe(true);
    expect(isEventName("order.deleted")).toBe(false);
    expect(isEventName("")).toBe(false);
    expect(RECEIVERS[ORDER_CREATED]).toEqual(["admin", "member"]);
    expect(RECEIVERS[THRESHOLD_REACHED]).toEqual(["admin", "member"]);
  });

  it("order.created carries no contact details, and refuses any field it doesn't document", () => {
    const schema = z.toJSONSchema(PAYLOADS[ORDER_CREATED]) as { properties: Record<string, unknown>; additionalProperties: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["customerName", "lines", "orderDate", "orderNo", "total"]);
    expect(schema.additionalProperties).toBe(false);
    const ok = { orderNo: "INV-1", orderDate: "2026-12-01", customerName: "Ali Traders", total: 100, lines: 1 };
    expect(PAYLOADS[ORDER_CREATED].safeParse(ok).success).toBe(true);
    // A payload that grew an email, phone or address is refused before it is written.
    for (const extra of [{ email: "a@b.com" }, { phone: "0300" }, { city: "Lahore" }, { address: "1 Mall Road" }]) {
      expect(PAYLOADS[ORDER_CREATED].safeParse({ ...ok, ...extra }).success).toBe(false);
    }
    expect(PAYLOADS[ORDER_CREATED].safeParse({ ...ok, orderNo: "X".repeat(41) }).success).toBe(false);
    expect(PAYLOADS[ORDER_CREATED].safeParse({ ...ok, total: -1 }).success).toBe(false);
    expect(PAYLOADS[ORDER_CREATED].safeParse({ ...ok, lines: 0 }).success).toBe(false);
    expect(PAYLOADS[ORDER_CREATED].safeParse({ ...ok, orderDate: "01/12/2026" }).success).toBe(false);
  });

  it("sales.threshold_reached is the month, its total, the threshold and the order: nothing else", () => {
    const schema = z.toJSONSchema(PAYLOADS[THRESHOLD_REACHED]) as { properties: Record<string, unknown>; additionalProperties: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["month", "orderNo", "threshold", "total"]);
    expect(schema.additionalProperties).toBe(false);
    expect(PAYLOADS[THRESHOLD_REACHED].safeParse({ month: "2026-12", total: 10, threshold: 10, orderNo: "INV-2" }).success).toBe(true);
    expect(PAYLOADS[THRESHOLD_REACHED].safeParse({ month: "2026-12-01", total: 10, threshold: 10, orderNo: "INV-2" }).success).toBe(false);
  });

  it("subscription arguments are a closed, empty object", () => {
    expect(noArguments.safeParse({}).success).toBe(true);
    expect(noArguments.safeParse({ customer: "x" }).success).toBe(false);
    expect((z.toJSONSchema(noArguments) as { additionalProperties: boolean }).additionalProperties).toBe(false);
  });

  it("cursors round-trip, and anything this server didn't issue is refused", () => {
    expect(encodeCursor(0)).toBe("c1.0");
    expect(encodeCursor(42n)).toBe("c1.42");
    expect(decodeCursor(encodeCursor("123456789012345678"))).toBe(123456789012345678n);
    for (const bad of ["", "42", "c1.", "c1.-1", "c1.1.2", "c2.5", "C1.5", "c1.5 ", " c1.5", "c1.1234567890123456789", "c1.0x10"]) {
      expect(decodeCursor(bad), bad).toBeUndefined();
    }
  });
});

describe("isPublicAddress: only the public internet", () => {
  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254", // cloud metadata
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "::ffff:127.0.0.1", // IPv4-mapped loopback, dotted
    "::ffff:7f00:1", // the same, as the URL parser writes it
    "::ffff:10.0.0.5",
    "::ffff:169.254.169.254",
    "64:ff9b::a00:1", // NAT64, outside 2000::/3
    "2001:db8::1", // documentation
    "2001::1", // Teredo
    "2002:c0a8:101::1", // 6to4
    "3fff::1", // documentation
    "fe80::1%eth0", // a zone ID is local by definition
    "not-an-ip",
    "1.2.3",
    "256.1.1.1",
    "1:2:3:4:5:6:7:8:9",
  ])("refuses %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "[2606:4700::1]"])(
    "accepts %s",
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );
});

describe("checkCallbackUrl", () => {
  const publicDns = vi.fn(async () => ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);

  it("accepts an https URL on 443 whose every address is public, and returns it parsed", async () => {
    const check = await checkCallbackUrl("https://hooks.example.com/mcp?x=1", publicDns);
    expect(check.ok).toBe(true);
    expect(check.ok && check.url.href).toBe("https://hooks.example.com/mcp?x=1");
    expect((await checkCallbackUrl("https://hooks.example.com:443/mcp", publicDns)).ok).toBe(true);
  });

  it.each([
    ["http://hooks.example.com/mcp", "https"],
    ["ftp://hooks.example.com/mcp", "https"],
    ["not a url", "valid URL"],
    ["https://user:pass@hooks.example.com/mcp", "user name or password"],
    ["https://user@hooks.example.com/mcp", "user name or password"],
    ["https://hooks.example.com:8443/mcp", "port (443)"],
    ["https://localhost/mcp", "local"],
    ["https://api.localhost/mcp", "local"],
    ["https://printer.local/mcp", "local"],
    ["https://metadata.google.internal/computeMetadata", "local"],
    ["https://router.home.arpa/", "local"],
    ["https://intranet/", "local"],
    // BUGS.md 3: a trailing dot is the same name, and must not slip past the local-name check.
    ["https://localhost./mcp", "local"],
    ["https://svc.internal./hook", "local"],
    ["https://printer.local../hook", "local"],
    ["https://intranet./", "local"],
    ["https://127.0.0.1/mcp", "private"],
    ["https://2130706433/mcp", "private"], // 127.0.0.1 as one number; the URL parser normalises it
    ["https://0x7f.1/mcp", "private"],
    ["https://169.254.169.254/latest/meta-data", "private"],
    ["https://10.1.2.3/", "private"],
    ["https://[::1]/mcp", "private"],
    ["https://[::ffff:127.0.0.1]/mcp", "private"],
    ["https://[fd00::1]/mcp", "private"],
    [`https://hooks.example.com/${"a".repeat(2_000)}`, "too long"],
  ])("refuses %s (%s) without looking up any name", async (url, reason) => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const check = await checkCallbackUrl(url, resolve);
    expect(check.ok).toBe(false);
    expect(!check.ok && check.reason).toContain(reason);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("never looks up a literal address, and accepts a public one", async () => {
    const resolve = vi.fn(async () => ["10.0.0.1"]);
    expect((await checkCallbackUrl("https://93.184.216.34/hook", resolve)).ok).toBe(true);
    expect((await checkCallbackUrl("https://[2606:4700::1]/hook", resolve)).ok).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    [["10.0.0.5"], "private"],
    [["93.184.216.34", "10.0.0.5"], "private"], // one public and one private address: refused
    [["93.184.216.34", "::1"], "private"],
    [["93.184.216.34", "::ffff:127.0.0.1"], "private"],
    [["169.254.169.254"], "private"],
    [[], "no address"],
  ])("refuses a name that resolves to %j", async (addresses, reason) => {
    const check = await checkCallbackUrl("https://rebind.example.com/hook", async () => addresses);
    expect(check.ok).toBe(false);
    expect(!check.ok && check.reason).toContain(reason);
  });

  it("refuses a name that can't be looked up, and says that only this refusal may pass later", async () => {
    const check = await checkCallbackUrl("https://nowhere.example.com/hook", async () => {
      throw new Error("SERVFAIL");
    });
    expect(check).toEqual({ ok: false, reason: "its host name could not be looked up", retryable: true });
    // BUGS.md 2: everything else is final.
    expect(await checkCallbackUrl("https://rebind.example.com/hook", async () => ["10.0.0.5"])).toMatchObject({ ok: false, retryable: false });
    expect(await checkCallbackUrl("https://empty.example.com/hook", async () => [])).toMatchObject({ ok: false, retryable: false });
    expect(await checkCallbackUrl("https://localhost/hook", publicDns)).toMatchObject({ ok: false, retryable: false });
    expect(await checkCallbackUrl("not a url", publicDns)).toMatchObject({ ok: false, retryable: false });
  });

  it("refuses this server's own host, however it is written, without looking it up (BUGS.md 3)", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const ownHost = "learn-mcp-step-17.example.workers.dev";
    for (const url of [`https://${ownHost}/mcp`, `https://LEARN-MCP-STEP-17.example.workers.dev/hook`, `https://${ownHost}./mcp`, `https://${ownHost}:443/`]) {
      const check = await checkCallbackUrl(url, resolve, { ownHost });
      expect(check, url).toMatchObject({ ok: false, reason: "it is this server's own address", retryable: false });
    }
    expect(resolve).not.toHaveBeenCalled();
    // Another host on the same platform is fine.
    expect((await checkCallbackUrl("https://someone-else.example.workers.dev/hook", resolve, { ownHost })).ok).toBe(true);
  });

  it("by default, takes the server's own host from BETTER_AUTH_URL", async () => {
    // Tests run with BETTER_AUTH_URL=http://localhost; a public stand-in proves the default is read from it.
    const vars = env as unknown as Record<string, string>;
    const original = vars.BETTER_AUTH_URL!;
    vars.BETTER_AUTH_URL = "https://mcp.stockroom.example";
    try {
      expect(await checkCallbackUrl("https://mcp.stockroom.example/callback", publicDns)).toMatchObject({ ok: false, reason: "it is this server's own address" });
    } finally {
      vars.BETTER_AUTH_URL = original;
    }
  });

  it("canonicalUrl gives one spelling per endpoint (BUGS.md 5)", () => {
    for (const raw of ["https://Hook.Example.com/cb", "https://hook.example.com:443/cb", "https://hook.example.com./cb", "https://HOOK.example.com/cb#top"]) {
      expect(canonicalUrl(raw)?.href, raw).toBe("https://hook.example.com/cb");
    }
    expect(canonicalUrl("https://hook.example.com/cb?a=1")?.href).toBe("https://hook.example.com/cb?a=1"); // the query is part of it
    expect(canonicalUrl("https://hook.example.com/CB")?.href).not.toBe("https://hook.example.com/cb"); // paths are case-sensitive
    expect(canonicalUrl("not a url")).toBeNull();
  });

  it("by default asks DNS-over-HTTPS for A and AAAA, and reads only address records", async () => {
    const sent = stubNetwork((url) => {
      const type = new URL(url).searchParams.get("type");
      return Response.json({
        Answer:
          type === "A"
            ? [
                { type: 5, data: "cdn.example.net." }, // a CNAME: not an address
                { type: 1, data: "93.184.216.34" },
              ]
            : [{ type: 28, data: "fd00::1" }], // a private IPv6 address
      });
    });
    const check = await checkCallbackUrl("https://dual.example.com/hook");
    expect(check.ok).toBe(false); // the AAAA record is private
    expect(sent.map((s) => new URL(s.url).searchParams.get("type"))).toEqual(["A", "AAAA"]);
    expect(sent.every((s) => s.url.startsWith("https://cloudflare-dns.com/dns-query?name=dual.example.com"))).toBe(true);
  });
});

describe("Standard Webhooks secrets and signatures", () => {
  it("accepts whsec_ plus 24 to 64 bytes, and nothing else", () => {
    expect(secretBytes(secretOf(24))?.length).toBe(24);
    expect(secretBytes(secretOf(32))?.length).toBe(32);
    expect(secretBytes(secretOf(64))?.length).toBe(64);
    for (const bad of [secretOf(16), secretOf(23), secretOf(65), secretOf(32).slice("whsec_".length), `wh_${secretOf(32).slice(6)}`, "whsec_!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!", "whsec_"]) {
      expect(secretBytes(bad), bad).toBeNull();
    }
  });

  it("matches the Standard Webhooks reference test vector", async () => {
    // From the standard-webhooks specification's reference libraries.
    const signature = await sign("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("refuses to sign with a malformed secret", async () => {
    await expect(sign("not-a-secret", "msg_1", 1, "{}")).rejects.toThrow("not a Standard Webhooks secret");
  });

  it("makes high-entropy webhook-ids that never repeat", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newWebhookId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(newWebhookId("verification")).toMatch(/^msg_verification_[0-9a-f]{32}$/);
  });
});

describe("post: one signed delivery", () => {
  const url = new URL("https://hooks.example.com/mcp");
  const body = JSON.stringify({ eventId: "e1", name: "order.created" });

  it("sends the Standard Webhooks headers and the subscription id, never follows a redirect, and has a timeout", async () => {
    const secret = secretOf();
    const sent = stubNetwork(() => new Response("ok"));
    const before = Math.floor(Date.now() / 1000);
    const result = await post(url, { secrets: [secret], webhookId: "msg_abc", subscriptionId: "sub_123", body });
    expect(result).toEqual({ ok: true, status: 200, answer: "ok" });
    expect(sent).toHaveLength(1);
    const [{ init, headers }] = sent as [Sent];
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("webhook-id")).toBe("msg_abc");
    expect(headers.get("x-mcp-subscription-id")).toBe("sub_123");
    const timestamp = headers.get("webhook-timestamp")!;
    expect(Number(timestamp)).toBeGreaterThanOrEqual(before);
    expect(await verifies(secret, "msg_abc", timestamp, body, headers.get("webhook-signature")!)).toBe(true);
    // A different body doesn't verify: the signature covers it.
    expect(await verifies(secret, "msg_abc", timestamp, `${body} `, headers.get("webhook-signature")!)).toBe(false);
  });

  it("signs with both secrets during a rotation, so either verifies", async () => {
    const [current, previous] = [secretOf(), secretOf()];
    const sent = stubNetwork(() => new Response(null, { status: 204 }));
    await post(url, { secrets: [current, previous], webhookId: "msg_rot", subscriptionId: "sub_1", body });
    const header = sent[0]!.headers.get("webhook-signature")!;
    expect(header.split(" ")).toHaveLength(2);
    const ts = sent[0]!.headers.get("webhook-timestamp")!;
    expect(await verifies(current, "msg_rot", ts, body, header)).toBe(true);
    expect(await verifies(previous, "msg_rot", ts, body, header)).toBe(true);
    expect(await verifies(secretOf(), "msg_rot", ts, body, header)).toBe(false);
  });

  it.each([301, 302, 303, 307, 308])("treats a %i redirect as a final refusal and never fetches the Location", async (status) => {
    const sent = stubNetwork(() => new Response(null, { status, headers: { location: "https://169.254.169.254/latest/meta-data" } }));
    const result = await post(url, { secrets: [secretOf()], webhookId: "msg_r", subscriptionId: "sub_1", body });
    // BUGS.md 12: a redirect would only be refused the same way again, so it isn't retried.
    expect(result).toEqual({ ok: false, category: "http_4xx", retry: false });
    expect(sent.map((s) => s.url)).toEqual([url.href]);
  });

  it.each([
    // BUGS.md 12: only answers that can change by themselves are retried.
    [400, { ok: false, category: "http_4xx", retry: false }],
    [401, { ok: false, category: "http_4xx", retry: false }],
    [404, { ok: false, category: "http_4xx", retry: false }],
    [410, { ok: false, category: "http_4xx", retry: false }],
    [413, { ok: false, category: "http_4xx", retry: false }], // the extension: never retry a 413
    [408, { ok: false, category: "http_4xx", retry: true }], // Request Timeout
    [429, { ok: false, category: "http_4xx", retry: true }], // Too Many Requests
    [500, { ok: false, category: "http_5xx", retry: true }],
    [503, { ok: false, category: "http_5xx", retry: true }],
  ])("reports a %i as a category only, never the endpoint's own text", async (status, expected) => {
    stubNetwork(() => new Response("internal secret: db at 10.0.0.5, password hunter2", { status }));
    const result = await post(url, { secrets: [secretOf()], webhookId: "msg_e", subscriptionId: "sub_1", body });
    expect(result).toEqual(expected);
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("reports a refused connection and a timeout by category", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Network connection lost."))));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_c", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "connection_refused", retry: true });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_t", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "timeout", retry: true });
  });

  it("reports a TLS failure as tls_error, without the error's own words (BUGS.md 12)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("TLS peer's certificate is not trusted; reason = hostname mismatch"))));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_tls", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "tls_error", retry: true });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed", { cause: new Error("SSL handshake failed") }))));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_tls2", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "tls_error", retry: true });
  });

  it("an answer that stalls or breaks mid-body is a failed attempt, not a thrown error (BUGS.md 1)", async () => {
    // Headers arrive at once (200), then the body errors as the timeout fires.
    const stalled = (reason: Error) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{\"chall"));
          },
          pull(controller) {
            controller.error(reason);
          },
        }),
        { status: 200 },
      );
    stubNetwork(() => stalled(new DOMException("The operation timed out.", "TimeoutError")));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_slow", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "timeout", retry: true });
    stubNetwork(() => stalled(new TypeError("Network connection lost.")));
    expect(await post(url, { secrets: [secretOf()], webhookId: "msg_drop", subscriptionId: "sub_1", body })).toEqual({ ok: false, category: "connection_refused", retry: true });
    // And so verifyEndpoint answers with a category instead of throwing.
    stubNetwork(() => stalled(new DOMException("The operation timed out.", "TimeoutError")));
    expect(await verifyEndpoint(url, { secret: secretOf(), subscriptionId: "sub_1" })).toEqual({ ok: false, category: "timeout" });
  });

  it("reads at most 4 KB of an endpoint's answer", async () => {
    stubNetwork(() => new Response("x".repeat(100_000)));
    const result = await post(url, { secrets: [secretOf()], webhookId: "msg_big", subscriptionId: "sub_1", body });
    expect(result.ok && result.answer.length).toBe(4_096);
  });

  it("makes a fresh timestamp and signature on every attempt, keeping the webhook-id", async () => {
    const secret = secretOf();
    const sent = stubNetwork(() => new Response("ok"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
      await post(url, { secrets: [secret], webhookId: "msg_same", subscriptionId: "sub_1", body });
      vi.setSystemTime(new Date("2026-12-12T10:05:00Z"));
      await post(url, { secrets: [secret], webhookId: "msg_same", subscriptionId: "sub_1", body });
    } finally {
      vi.useRealTimers();
    }
    const [first, second] = sent as [Sent, Sent];
    expect(first.headers.get("webhook-id")).toBe(second.headers.get("webhook-id"));
    expect(Number(second.headers.get("webhook-timestamp")) - Number(first.headers.get("webhook-timestamp"))).toBe(300);
    expect(first.headers.get("webhook-signature")).not.toBe(second.headers.get("webhook-signature"));
  });
});

describe("verifyEndpoint: the anti-flooding handshake", () => {
  const url = new URL("https://hooks.example.com/mcp");

  it("passes only when the endpoint echoes the one-time challenge", async () => {
    const secret = secretOf();
    const sent = stubNetwork((_, body) => Response.json({ challenge: (JSON.parse(body) as { challenge: string }).challenge }));
    expect(await verifyEndpoint(url, { secret, subscriptionId: "sub_v" })).toEqual({ ok: true });
    const [{ headers, body }] = sent as [Sent];
    expect(JSON.parse(body)).toEqual({ type: "verification", challenge: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(headers.get("webhook-id")).toMatch(/^msg_verification_/);
    expect(headers.get("x-mcp-subscription-id")).toBe("sub_v");
    expect(await verifies(secret, headers.get("webhook-id")!, headers.get("webhook-timestamp")!, body, headers.get("webhook-signature")!)).toBe(true);
  });

  it.each([
    ["a wrong echo", () => Response.json({ challenge: "00000000-0000-0000-0000-000000000000" })],
    ["no echo at all", () => new Response("ok")],
    ["an echo that isn't a string", () => Response.json({ challenge: 12345 })],
    ["the echo in the wrong field", () => Response.json({ token: "anything" })],
  ])("fails with challenge_failed on %s", async (_, respond) => {
    stubNetwork(respond);
    expect(await verifyEndpoint(url, { secret: secretOf(), subscriptionId: "sub_v" })).toEqual({ ok: false, category: "challenge_failed" });
  });

  it("passes on the POST's failure category when the endpoint refuses", async () => {
    stubNetwork(() => new Response("nope", { status: 503 }));
    expect(await verifyEndpoint(url, { secret: secretOf(), subscriptionId: "sub_v" })).toEqual({ ok: false, category: "http_5xx" });
  });
});

describe("the events queue message", () => {
  const good = {
    v: 1,
    envelope: { orgId: "org_A", userId: "user_1", requestId: "relay:1" },
    subscriptionId: `sub_${"a".repeat(32)}`,
    seq: "42",
    webhookId: "msg_0123456789abcdef",
  };

  it("accepts a well-formed delivery", () => {
    expect(deliverMessageSchema.safeParse(good).success).toBe(true);
  });

  it.each([
    ["an extra field (say, a payload smuggled in)", { ...good, data: { orderNo: "INV-1" } }],
    ["a missing envelope", { ...good, envelope: undefined }],
    ["an envelope with an extra field", { ...good, envelope: { ...good.envelope, role: "admin" } }],
    ["a subscription id of the wrong shape", { ...good, subscriptionId: "sub_xyz" }],
    ["a seq that isn't a number", { ...good, seq: "1; DROP TABLE events" }],
    ["a webhook-id with a header-breaking character", { ...good, webhookId: "msg_a\r\nx-evil: 1" }],
    ["another version", { ...good, v: 2 }],
  ])("refuses %s", (_, body) => {
    expect(deliverMessageSchema.safeParse(body).success).toBe(false);
  });
});
