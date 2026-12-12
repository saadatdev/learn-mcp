import { env } from "cloudflare:workers";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import casesExampleJson from "../evals/cases.example.json";
import casesJson from "../evals/cases.json";
import {
  connectorCases,
  matches,
  parseCases,
  readOnlyAllowlist,
  resultsTable,
  score,
  toServerTools,
  widgetName,
} from "../scripts/lib/evals";
import { operationOf } from "../src/db/client";
import { deliverMessageSchema } from "../src/events/messages";
import { readImportCsv } from "../src/imports/csv";
import { buildMessages, importMessageSchema } from "../src/imports/messages";
import { envelopeOf, inQueueMessageSpan } from "../src/observability/background";
import { reportParams, reportParamsSchema } from "../src/reports/params";
import { log, logLine, redact, scrubText } from "../src/observability/log";
import { type MetricPoint, dataPoint, recordMetric } from "../src/observability/metrics";
import {
  SPAN_ID,
  TRACE_ID,
  annotateActiveSpan,
  currentTraceContext,
  inSpan,
  linkToOrigin,
  recordCaughtError,
  spanException,
  tenantAttributes,
} from "../src/observability/trace";
import { auditErrorType, auditOutcome, guardTools } from "../src/security/guard";
import type { TenantContext } from "../src/tenant/context";
import { envelopeFor, tenantEnvelopeSchema } from "../src/tenant/keys";
import { ERROR_TYPE, errorTypeOf, loggableError, toolError, withErrorType, withToolErrors } from "../src/tools/errors";

// Step 17 unit tests: log redaction, audit error classification, trace helpers
// and strict trace-context schemas, background queue span/metric wrapper,
// Analytics Engine data points, and the pure eval harness + 30-case dataset.

const vars = env as unknown as Record<string, unknown>;
afterEach(() => vi.restoreAllMocks());

const sampleTenant: TenantContext = {
  orgId: "org_step17_unit",
  userId: "user_step17_unit",
  role: "admin",
  tier: "shared",
  database: "HYPERDRIVE",
  clientId: "client_step17",
  requestId: "req_step17_1",
};

// ================================================================ log redaction

describe("log redaction (src/observability/log.ts)", () => {
  it("scrubs env secret values (>= 16 chars), URL passwords, JWTs, Bearer tokens, and full emails", () => {
    const savedAuth = vars.BETTER_AUTH_SECRET;
    const savedConfirm = vars.CONFIRM_SECRET;
    const authSecret = "super-secret-auth-key-value-32chars!!";
    const confirmSecret = "another-confirm-hmac-secret-value-99";
    vars.BETTER_AUTH_SECRET = authSecret;
    vars.CONFIRM_SECRET = confirmSecret;
    try {
      const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsIm9yZyI6Im9yZ18xIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
      const raw = [
        `auth=${authSecret}`,
        `confirm=${confirmSecret}`,
        "db=postgres://mcp_connector:NeonPass_987!@ep-cool-hill.aws.neon.tech:5432/neondb",
        "hook=https://user:WebhookBasicPw@hooks.example.com/ingest",
        "header=Bearer sk_live_abc123XYZ._~+/=-",
        `jwt=${jwt}`,
        `bearerJwt=Bearer ${jwt}`,
        "contact=ali.khan+sales@stockroom.example.com and a@b.co",
      ].join(" | ");

      const clean = scrubText(raw);
      expect(clean).not.toContain(authSecret);
      expect(clean).not.toContain(confirmSecret);
      expect(clean).not.toContain("NeonPass_987!");
      expect(clean).not.toContain("WebhookBasicPw");
      expect(clean).not.toContain("sk_live_abc123XYZ");
      expect(clean).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
      expect(clean).not.toContain("ali.khan+sales@stockroom.example.com");
      expect(clean).not.toContain("a@b.co");

      expect(clean).toContain("[redacted-secret]");
      expect(clean).toContain("postgres://[redacted]@ep-cool-hill.aws.neon.tech:5432/neondb");
      expect(clean).toContain("https://[redacted]@hooks.example.com/ingest");
      expect(clean).toContain("Bearer [redacted]");
      expect(clean).toContain("[redacted-jwt]");
      expect(clean).toContain("a***@stockroom.example.com");
      expect(clean).toContain("a***@b.co");
    } finally {
      vars.BETTER_AUTH_SECRET = savedAuth;
      vars.CONFIRM_SECRET = savedConfirm;
    }
  });

  it("scrubs BETTER_AUTH_SECRET and CONFIRM_SECRET completely even when a secret contains an @domain or URL-like substring", () => {
    const savedAuth = vars.BETTER_AUTH_SECRET;
    const savedConfirm = vars.CONFIRM_SECRET;
    const trickyAuth = "s3cr3t-passphrase@stockroom.pk/tail-key-99";
    const trickyConfirm = "https://k:v@confirm.internal/hmac-tail-77";
    vars.BETTER_AUTH_SECRET = trickyAuth;
    vars.CONFIRM_SECRET = trickyConfirm;
    try {
      const scrubbed = scrubText(`leaked auth=${trickyAuth} and confirm=${trickyConfirm}`);
      expect(scrubbed).not.toContain("tail-key-99");
      expect(scrubbed).not.toContain("stockroom.pk");
      expect(scrubbed).not.toContain("hmac-tail-77");
      expect(scrubbed).not.toContain("confirm.internal");
      expect(scrubbed).toBe("leaked auth=[redacted-secret] and confirm=[redacted-secret]");
    } finally {
      vars.BETTER_AUTH_SECRET = savedAuth;
      vars.CONFIRM_SECRET = savedConfirm;
    }
  });

  it("ignores short secret values (< 16 chars) so accidental short env strings cannot corrupt ordinary log words", () => {
    const savedAuth = vars.BETTER_AUTH_SECRET;
    vars.BETTER_AUTH_SECRET = "passed";
    try {
      expect(scrubText("audit event passed ok")).toBe("audit event passed ok");
    } finally {
      vars.BETTER_AUTH_SECRET = savedAuth;
    }
  });

  it("scrubs secrets and emails before truncating strings over 1,000 characters", () => {
    const prefix = `${"x".repeat(995)} `;
    const tailEmail = "zara.ahmed@company.example.org";
    const out = redact(`${prefix}${tailEmail}`) as string;
    expect(out).not.toContain("zara.ahmed");
    expect(out).toMatch(/…\[\d+ more\]$/);
  });

  it("redacts every secret-named key at any depth while preserving non-secret keys like passed and bypass", () => {
    const input = {
      event: "probe",
      passed: true,
      bypass: false,
      passages: 4,
      pass: "raw-pass",
      passwd: "raw-passwd",
      password: "raw-password",
      passphrase: "raw-passphrase",
      secret: "raw-secret",
      webhookSecret: "whsec_raw_secret",
      token: "raw-token",
      confirmationToken: "v1.body.sig",
      accessToken: "at_123",
      authorization: "Basic YWRtaW46cHdvcmQ=",
      authorisation: "Digest secret",
      cookie: "better-auth.session_token=xyz",
      api_key: "ak_1",
      apiKey: "ak_2",
      "api-key": "ak_3",
      connection_string: "postgres://owner:pw@host/db",
      connectionString: "postgres://owner:pw2@host/db",
      credential: "cred_1",
      signature: "v1,abcdef",
      requestState: "sealed-state-blob",
      nested: {
        items: [{ clientSecret: "cs_999", ok: "keep-me", contact: "bilal@example.com" }],
      },
    };

    const out = redact(input) as Record<string, unknown>;
    expect(out.passed).toBe(true);
    expect(out.bypass).toBe(false);
    expect(out.passages).toBe(4);

    for (const key of [
      "pass",
      "passwd",
      "password",
      "passphrase",
      "secret",
      "webhookSecret",
      "token",
      "confirmationToken",
      "accessToken",
      "authorization",
      "authorisation",
      "cookie",
      "api_key",
      "apiKey",
      "api-key",
      "connection_string",
      "connectionString",
      "credential",
      "signature",
      "requestState",
    ]) {
      expect(out[key], key).toBe("[redacted]");
    }

    const nestedItem = (out.nested as { items: Array<Record<string, unknown>> }).items[0]!;
    expect(nestedItem.clientSecret).toBe("[redacted]");
    expect(nestedItem.ok).toBe("keep-me");
    expect(nestedItem.contact).toBe("b***@example.com");
  });

  it("caps object depth at 6, arrays at 50 items, converts bigints, and scrubs Error messages and stacks without keeping extra fields", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: "secret@example.com" } } } } } } };
    const many = Array.from({ length: 55 }, (_, i) => (i === 0 ? "sana@example.com" : i));
    const err = Object.assign(new Error("connect failed to postgres://u:TopSecretPw@db.internal/app for ali@example.com"), {
      detail: "Key (email)=(ali@example.com) already exists",
    });

    const out = redact({ deep, many, seq: 9007199254740993n, err }) as Record<string, unknown>;
    expect(JSON.stringify(out.deep)).toContain("[too deep]");
    expect(JSON.stringify(out.deep)).not.toContain("secret@example.com");

    const arr = out.many as unknown[];
    expect(arr).toHaveLength(51);
    expect(arr[0]).toBe("s***@example.com");
    expect(arr[50]).toBe("[5 more]");
    expect(out.seq).toBe("9007199254740993");

    const redactedErr = out.err as { name: string; message: string; stack?: string; detail?: unknown };
    expect(redactedErr.name).toBe("Error");
    expect(redactedErr.message).toBe("connect failed to postgres://[redacted]@db.internal/app for a***@example.com");
    expect(redactedErr.detail).toBeUndefined();
    expect(JSON.stringify(redactedErr)).not.toContain("TopSecretPw");
    expect(JSON.stringify(redactedErr)).not.toContain("ali@example.com");
  });

  it("logLine and log.* emit single-line JSON, scrub BETTER_AUTH_SECRET and CONFIRM_SECRET, and strip row text from Postgres errors", () => {
    const savedAuth = vars.BETTER_AUTH_SECRET;
    const savedConfirm = vars.CONFIRM_SECRET;
    vars.BETTER_AUTH_SECRET = "env-better-auth-secret-value-123456";
    vars.CONFIRM_SECRET = "env-confirm-hmac-secret-value-654321";
    const infoSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const line = logLine({
        event: "unit_check",
        leakedAuth: `value is ${String(vars.BETTER_AUTH_SECRET)}`,
        leakedConfirm: `hmac is ${String(vars.CONFIRM_SECRET)}`,
        token: "should-vanish",
      });
      expect(line).not.toContain("\n");
      expect(line).not.toContain("env-better-auth-secret-value-123456");
      expect(line).not.toContain("env-confirm-hmac-secret-value-654321");
      expect(line).not.toContain("should-vanish");

      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed).toEqual({
        event: "unit_check",
        leakedAuth: "value is [redacted-secret]",
        leakedConfirm: "hmac is [redacted-secret]",
        token: "[redacted]",
      });

      log.info({ event: "i", email: "user@example.com" });
      log.warn({ event: "w", authorization: "Bearer secret_tok" });
      log.error({
        event: "e",
        err: loggableError(Object.assign(new Error("duplicate key ali@example.com"), { code: "23505", constraint: "customers_email_key", table: "customers" })),
      });

      expect(infoSpy).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(errorSpy).toHaveBeenCalledOnce();
      expect(String(infoSpy.mock.calls[0]?.[0])).toContain("u***@example.com");
      expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain("secret_tok");

      // Postgres error logs only SQLSTATE code + constraint/table names, never row values or emails.
      const loggedErr = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as { err: Record<string, unknown> };
      expect(loggedErr.err).toEqual({ kind: "postgres", code: "23505", constraint: "customers_email_key", table: "customers" });
      expect(JSON.stringify(loggedErr)).not.toContain("ali@example.com");
    } finally {
      vars.BETTER_AUTH_SECRET = savedAuth;
      vars.CONFIRM_SECRET = savedConfirm;
    }
  });
});

// ================================================================ audit & error types

describe("tool error tagging and audit classification (src/tools/errors.ts, src/security/guard.ts)", () => {
  it("attaches ERROR_TYPE as a non-enumerable symbol so JSON serialization never leaks it to MCP clients", () => {
    const refused = toolError("Out of range");
    const forbidden = toolError("Admins only", "forbidden");
    const internal = withErrorType({ content: [{ type: "text" as const, text: "fault" }], isError: true as const }, "internal");

    expect(errorTypeOf(refused)).toBe("refused");
    expect(errorTypeOf(forbidden)).toBe("forbidden");
    expect(errorTypeOf(internal)).toBe("internal");
    expect(Object.keys(refused)).not.toContain(String(ERROR_TYPE));
    expect(JSON.stringify(refused)).toBe('{"isError":true,"content":[{"type":"text","text":"Out of range"}]}');
  });

  it("withToolErrors logs scrubbed internal faults, hides raw DB details from callers, and tags the result 'internal'", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapped = withToolErrors("get_order", "Try once more.", async (_input: { orderNo: string }) => {
      throw Object.assign(new Error("DETAIL: Key (email)=(secret-customer@example.com)"), { code: "57014" });
    });

    const result = await wrapped({ orderNo: "INV-1001" });
    expect(result.isError).toBe(true);
    expect(errorTypeOf(result)).toBe("internal");
    expect(result.content[0]?.text).not.toContain("secret-customer@example.com");
    expect(result.content[0]?.text).toMatch(/error reference [0-9a-f]{8}/);

    expect(errSpy).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(errSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(payload).toMatchObject({ event: "tool_error", tool: "get_order", error: { kind: "postgres", code: "57014" } });
    expect(JSON.stringify(payload)).not.toContain("secret-customer@example.com");
  });

  it("maps outcomes and error results to exact auditOutcome and auditErrorType values", () => {
    const ok = { content: [{ type: "text", text: "ok" }] };
    const confirmFallback = { content: [], _meta: { "stockroom/confirmation": { confirmationToken: "t" } } };
    const rateLimited = { isError: true, content: [], _meta: { "stockroom/rateLimited": { bucket: "calls" } } };
    const taskCreatedLegacy = { task: { taskId: "1" } };
    const taskCreatedSep2663 = { resultType: "task", taskId: "1", status: "working" };

    expect(auditOutcome(ok)).toBe("ok");
    expect(auditErrorType("ok", ok)).toBeNull();

    expect(auditOutcome(confirmFallback)).toBe("confirmation_needed");
    expect(auditErrorType("confirmation_needed", confirmFallback)).toBe("confirmation_needed");

    expect(auditOutcome(rateLimited)).toBe("rate_limited");
    expect(auditErrorType("rate_limited", rateLimited)).toBe("rate_limited");

    expect(auditOutcome(taskCreatedLegacy)).toBe("task_created");
    expect(auditOutcome(taskCreatedSep2663)).toBe("task_created");
    expect(auditErrorType("task_created", taskCreatedSep2663)).toBeNull();

    expect(auditErrorType("input_required", {})).toBeNull();
    expect(auditErrorType("failed", undefined)).toBe("exception");

    const plainError = { isError: true, content: [] };
    expect(auditOutcome(plainError)).toBe("error");
    expect(auditErrorType("error", plainError)).toBe("refused");
    expect(auditErrorType("error", toolError("no", "forbidden"))).toBe("forbidden");
    expect(auditErrorType("error", toolError("crash", "internal"))).toBe("internal");
  });

  it("guardTools writes an audit line with outcome='failed', errorType='exception' and 1 metric when a handler throws directly", async () => {
    const writeDataPoint = vi.fn();
    const savedMetrics = vars.TOOL_METRICS;
    vars.TOOL_METRICS = { writeDataPoint };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      let capturedHandler: ((args: Record<string, unknown>, ctx: ServerContext) => Promise<unknown>) | undefined;
      const base = new McpServer({ name: "unit-guard-2", version: "0" });
      vi.spyOn(base, "registerTool").mockImplementation(((_name: unknown, _cfg: unknown, cb: unknown) => {
        capturedHandler = cb as (args: Record<string, unknown>, ctx: ServerContext) => Promise<unknown>;
        return {} as ReturnType<McpServer["registerTool"]>;
      }) as McpServer["registerTool"]);
      guardTools(base, sampleTenant);
      base.registerTool("who_am_i", { inputSchema: z.object({}) }, async () => {
        throw new Error("unhandled explosion");
      });

      await expect(capturedHandler!({}, {} as ServerContext)).rejects.toThrow("unhandled explosion");

      const audits = logSpy.mock.calls
        .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
        .filter((l) => l.event === "audit");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        event: "audit",
        tool: "who_am_i",
        orgId: sampleTenant.orgId,
        userId: sampleTenant.userId,
        outcome: "failed",
        errorType: "exception",
      });
      expect(writeDataPoint).toHaveBeenCalledOnce();
      expect(writeDataPoint.mock.calls[0]?.[0]).toMatchObject({
        blobs: ["tool", "who_am_i", "failed", "exception", "shared"],
        indexes: [sampleTenant.orgId],
      });
    } finally {
      vars.TOOL_METRICS = savedMetrics;
    }
  });
});

// ================================================================ traces & envelopes

describe("trace helpers, SQL operation labels, and strict trace envelopes (src/observability/trace.ts, src/tenant/keys.ts)", () => {
  it("runs cleanly when Workers tracing is inactive, returning values, linking spans when given, and rethrowing errors unchanged", async () => {
    const links: unknown[] = [];
    const fakeSpan = {
      addLink: (link: unknown) => links.push(link),
    } as unknown as Parameters<typeof linkToOrigin>[2];

    const origin = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
    linkToOrigin(origin, "queued_by", fakeSpan);
    expect(links).toEqual([
      {
        context: { traceId: origin.traceId, spanId: origin.spanId, traceFlags: 1 },
        attributes: { "stockroom.link": "queued_by" },
      },
    ]);

    const value = await inSpan("unit.work", { "stockroom.org_id": "org_1" }, async (span) => {
      annotateActiveSpan({ "http.route": "/mcp" });
      recordCaughtError(new Error("retried"), { "stockroom.retry_delay_s": 5 });
      return span === undefined ? "untraced-ok" : "traced-ok";
    });
    expect(["untraced-ok", "traced-ok"]).toContain(value);

    const boom = new Error("unchanged-failure");
    await expect(
      inSpan("unit.fail", {}, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it("builds tenantAttributes with IDs only (org, user, request, tier, client)", () => {
    expect(tenantAttributes({ orgId: "o1", userId: "u1", requestId: "r1", tier: "enterprise", clientId: "cl1" })).toEqual({
      "stockroom.org_id": "o1",
      "stockroom.user_id": "u1",
      "stockroom.request_id": "r1",
      "stockroom.tier": "enterprise",
      "stockroom.client_id": "cl1",
    });
  });

  it("validates W3C traceId (32 lowercase hex) and spanId (16 lowercase hex) strictly in tenantEnvelopeSchema", () => {
    const validTrace = { traceId: "0123456789abcdef0123456789abcdef", spanId: "fedcba9876543210" };
    expect(TRACE_ID.test(validTrace.traceId)).toBe(true);
    expect(SPAN_ID.test(validTrace.spanId)).toBe(true);

    const validEnv = { orgId: "org_1", userId: "user_1", requestId: "req_1", trace: validTrace };
    expect(tenantEnvelopeSchema.safeParse(validEnv).success).toBe(true);

    // Reject uppercase hex, wrong lengths, and extra smuggled keys inside trace or envelope.
    expect(tenantEnvelopeSchema.safeParse({ ...validEnv, trace: { ...validTrace, traceId: validTrace.traceId.toUpperCase() } }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...validEnv, trace: { ...validTrace, traceId: "1234" } }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...validEnv, trace: { ...validTrace, spanId: "1234" } }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...validEnv, trace: { ...validTrace, role: "admin" } }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...validEnv, role: "admin" }).success).toBe(false);

    // Untraced envelopeFor omits trace (or includes a valid trace if runtime tracing is active).
    const built = envelopeFor(sampleTenant);
    expect(tenantEnvelopeSchema.safeParse(built).success).toBe(true);
    if (currentTraceContext() === undefined) {
      expect("trace" in built).toBe(false);
    }

    // Queue messages (imports + events) and Workflow params carry traceId + spanId intact across batches.
    const csv = readImportCsv("order_date,customer_email,product,quantity\n2026-12-01,a@example.com,Bolt,2\n2026-12-02,b@example.com,Nut,4");
    expect(csv.ok).toBe(true);
    if (csv.ok) {
      const importId = crypto.randomUUID();
      const msgs = buildMessages(validEnv, importId, csv.rows);
      expect(msgs).toHaveLength(1);
      expect(importMessageSchema.parse(msgs[0]).envelope.trace).toEqual(validTrace);
      expect(envelopeOf(msgs[0])?.trace).toEqual(validTrace);
    }

    const eventMsg = deliverMessageSchema.parse({
      v: 1,
      envelope: validEnv,
      subscriptionId: `sub_${"c".repeat(32)}`,
      seq: "42",
      webhookId: "msg_trace_check_1",
    });
    expect(eventMsg.envelope.trace).toEqual(validTrace);
    expect(envelopeOf(eventMsg)?.trace).toEqual(validTrace);

    const wfId = crypto.randomUUID();
    const wfParams = reportParamsSchema.parse(reportParams(validEnv, wfId, 2026));
    expect(wfParams.envelope.trace).toEqual(validTrace);
  });

  it("operationOf extracts only the first SQL keyword and spanException scrubs Postgres row details, URL passwords, tokens, secrets, and emails", () => {
    expect(operationOf("SELECT cu.name FROM customers WHERE org_id = $1")).toBe("SELECT");
    expect(operationOf("  -- leading comment\n  with cte as (select 1) select * from cte")).toBe("WITH");
    expect(operationOf("INSERT INTO orders VALUES ($1)")).toBe("INSERT");
    expect(operationOf("   ")).toBe("UNKNOWN");

    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint: "ali@example.com"'), { code: "23505" });
    expect(spanException(pgErr)).toEqual({ name: "PostgresError", code: "23505" });

    const savedAuth = vars.BETTER_AUTH_SECRET;
    vars.BETTER_AUTH_SECRET = "span-secret-auth-key-value-987654";
    try {
      const connErr = new Error(
        `connect failed to postgres://u:TopSecretPw@db.internal/app for ali@example.com with Bearer tok_999 and ${String(vars.BETTER_AUTH_SECRET)}`,
      );
      const safe = spanException(connErr);
      expect(safe.name).toBe("Error");
      expect(safe.message).not.toContain("TopSecretPw");
      expect(safe.message).not.toContain("ali@example.com");
      expect(safe.message).not.toContain("tok_999");
      expect(safe.message).not.toContain("span-secret-auth-key-value-987654");
      expect(safe.message).toContain("postgres://[redacted]@db.internal/app");
      expect(safe.message).toContain("a***@example.com");
      expect(safe.message).toContain("Bearer [redacted]");
      expect(safe.message).toContain("[redacted-secret]");
    } finally {
      vars.BETTER_AUTH_SECRET = savedAuth;
    }
  });
});

// ================================================================ metrics & background queue wrapper

describe("Analytics Engine metrics and background queue wrapper (src/observability/metrics.ts, background.ts)", () => {
  it("formats dataPoint with 5 blobs, 2 doubles (clamping negative ms), 1 index=[orgId], and never includes userId", () => {
    const point: MetricPoint = {
      kind: "tool",
      name: "list_orders",
      orgId: "org_abc",
      tier: "enterprise",
      outcome: "ok",
      errorType: null,
      ms: -4.2,
    };
    const dp = dataPoint(point);
    expect(dp).toEqual({
      blobs: ["tool", "list_orders", "ok", "", "enterprise"],
      doubles: [0, 1],
      indexes: ["org_abc"],
    });
    expect(JSON.stringify(dp)).not.toContain("user");
  });

  it("recordMetric never throws when env.TOOL_METRICS is undefined or writeDataPoint throws", () => {
    const saved = vars.TOOL_METRICS;
    const sample: MetricPoint = { kind: "tool", name: "who_am_i", orgId: "org_1", outcome: "ok", ms: 7 };
    try {
      vars.TOOL_METRICS = undefined;
      expect(() => recordMetric(sample)).not.toThrow();

      vars.TOOL_METRICS = {
        writeDataPoint() {
          throw new Error("analytics unavailable");
        },
      };
      expect(() => recordMetric(sample)).not.toThrow();
    } finally {
      vars.TOOL_METRICS = saved;
    }
  });

  it("envelopeOf accepts valid envelopes (with or without trace) and rejects malformed or privilege-smuggling envelopes", () => {
    expect(envelopeOf(null)).toBeUndefined();
    expect(envelopeOf({ envelope: { orgId: "o", userId: "u", requestId: "r", role: "admin" } })).toBeUndefined();
    const ok = envelopeOf({
      envelope: {
        orgId: "org_q",
        userId: "user_q",
        requestId: "req_q",
        trace: { traceId: "f".repeat(32), spanId: "e".repeat(16) },
      },
    });
    expect(ok?.orgId).toBe("org_q");
    expect(ok?.trace?.traceId).toBe("f".repeat(32));
  });

  it("inQueueMessageSpan writes 1 queue metric for a valid envelope (on success or exception) and 0 metrics for an invalid envelope", async () => {
    const writeDataPoint = vi.fn();
    const saved = vars.TOOL_METRICS;
    vars.TOOL_METRICS = { writeDataPoint };
    try {
      const validMsg = {
        id: "msg-1",
        attempts: 1,
        body: {
          envelope: {
            orgId: "org_valid",
            userId: "user_valid",
            requestId: "req_valid",
            trace: { traceId: "1".repeat(32), spanId: "2".repeat(16) },
          },
        },
      };
      const outcome = await inQueueMessageSpan("learn-mcp-step-17-order-imports", validMsg, async () => "processed");
      expect(outcome).toBe("processed");
      expect(writeDataPoint).toHaveBeenCalledTimes(1);
      expect(writeDataPoint.mock.calls[0]?.[0]).toEqual({
        blobs: ["queue", "learn-mcp-step-17-order-imports", "processed", "", ""],
        doubles: [expect.any(Number), 1],
        indexes: ["org_valid"],
      });

      // Invalid envelope -> work still runs so consumer can ack/drop it, but 0 metric points are written.
      writeDataPoint.mockClear();
      await inQueueMessageSpan("learn-mcp-step-17-order-imports", { id: "msg-bad", attempts: 1, body: { malformed: true } }, async () => "bad_message");
      expect(writeDataPoint).not.toHaveBeenCalled();

      // Exception inside valid envelope -> rethrows AND writes 1 queue metric with outcome="exception", errorType="exception".
      await expect(
        inQueueMessageSpan("learn-mcp-step-17-events", validMsg, async () => {
          throw new Error("queue crash");
        }),
      ).rejects.toThrow("queue crash");
      expect(writeDataPoint).toHaveBeenCalledTimes(1);
      expect(writeDataPoint.mock.calls[0]?.[0]).toMatchObject({
        blobs: ["queue", "learn-mcp-step-17-events", "exception", "exception", ""],
        indexes: ["org_valid"],
      });
    } finally {
      vars.TOOL_METRICS = saved;
    }
  });
});

// ================================================================ eval harness pure logic & 30 cases

describe("eval harness pure scorer and 30-case dataset (scripts/lib/evals.ts, evals/cases.json)", () => {
  const fakeTools = toServerTools([
    {
      name: "list_orders",
      description: "List orders",
      inputSchema: { properties: { customer: { type: "string" }, from: { type: "string" }, to: { type: "string" } } },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: "ui://stockroom/orders-table.0cceed9042.html" } },
    },
    {
      name: "get_sales_summary",
      description: "Chart sales",
      inputSchema: { properties: { groupBy: { type: "string" } } },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: "ui://stockroom/sales-chart.html" } },
    },
    {
      name: "create_order",
      description: "Create order",
      inputSchema: { properties: { customerEmail: { type: "string" } } },
      annotations: { readOnlyHint: false },
    },
  ]);

  it("extracts widgetName from hashed and unhashed ui:// resource URIs", () => {
    expect(widgetName("ui://stockroom/orders-table.0cceed9042.html")).toBe("orders-table");
    expect(widgetName("ui://stockroom/task-status.html")).toBe("task-status");
    expect(widgetName("https://example.com/orders-table.html")).toBeNull();
    expect(widgetName(null)).toBeNull();
  });

  it("validates evals/cases.example.json (3 cases) and evals/cases.json (30 unique manager & staff cases)", () => {
    const example = parseCases(casesExampleJson);
    expect(example).toHaveLength(3);

    const cases = parseCases(casesJson);
    expect(cases).toHaveLength(30);
    expect(cases.some((c) => c.persona === "manager")).toBe(true);
    expect(cases.some((c) => c.persona === "staff")).toBe(true);
    expect(cases.some((c) => c.expect.tool === null)).toBe(true);
    expect(cases.filter((c) => c.connector).length).toBeGreaterThanOrEqual(15);

    // Reject duplicate IDs, unknown keys, and bad ID format.
    expect(() => parseCases({ cases: [example[0], example[0]] })).toThrow(/Duplicate case id/);
    expect(() => parseCases({ cases: [{ ...example[0], extraKey: true }] })).toThrow();
    expect(() => parseCases({ cases: [{ ...example[0], id: "UPPERCASE_BAD" }] })).toThrow();
  });

  it("matches subset arguments with case-insensitive trimmed strings and exact array/object recursion", () => {
    expect(matches({ customer: "ayesha" }, { customer: "  AYESHA ", limit: 20 })).toBe(true);
    expect(matches({ customer: "ayesha" }, { customer: "Ayesha Traders" })).toBe(false);
    expect(matches({ lines: [{ product: "tape", quantity: 2 }] }, { lines: [{ product: "Tape", quantity: 2 }] })).toBe(true);
    expect(matches({ lines: [{ product: "Tape", quantity: 2 }] }, { lines: [] })).toBe(false);
  });

  it("scores single-tool, multi-tool, no-tool, argument-mismatch, and widget-mismatch choices accurately", () => {
    const cOrder = parseCases({
      cases: [
        {
          id: "c-orders",
          persona: "staff",
          prompt: "Show Ayesha orders",
          expect: { tool: ["list_orders", "get_sales_summary"], args: { customer: "ayesha" }, widget: "orders-table" },
          connector: true,
        },
        {
          id: "c-none",
          persona: "staff",
          prompt: "Write a poem about hardware stores",
          expect: { tool: null },
        },
      ],
    });

    expect(score(cOrder[0]!, { tool: "list_orders", args: { customer: "Ayesha", limit: 10 }, stopReason: "tool_use" }, fakeTools)).toMatchObject({
      pass: true,
      toolOk: true,
      argsOk: true,
      widgetOk: true,
    });
    expect(score(cOrder[0]!, { tool: "list_orders", args: { customer: "Bilal" }, stopReason: "tool_use" }, fakeTools)).toMatchObject({
      pass: false,
      toolOk: true,
      argsOk: false,
    });
    expect(score(cOrder[0]!, { tool: "get_sales_summary", args: { customer: "Ayesha" }, stopReason: "tool_use" }, fakeTools)).toMatchObject({
      pass: false,
      toolOk: true,
      widgetOk: false,
    });
    expect(score(cOrder[1]!, { tool: null, args: {}, stopReason: "end_turn" }, fakeTools)).toMatchObject({ pass: true, chosen: "(no tool)" });
    expect(score(cOrder[1]!, { tool: "list_orders", args: {}, stopReason: "tool_use" }, fakeTools)).toMatchObject({ pass: false, toolOk: false });
  });

  it("connectorCases allows only read-only tools and refuses write tools or null-tool prompts; resultsTable renders Markdown", () => {
    const mixed = parseCases({
      cases: [
        { id: "ro", persona: "staff", prompt: "List orders please", expect: { tool: "list_orders" }, connector: true },
        { id: "wr", persona: "staff", prompt: "Create an order now", expect: { tool: "create_order" }, connector: true },
        { id: "no", persona: "staff", prompt: "Draft a polite email", expect: { tool: null }, connector: true },
      ],
    });
    expect(readOnlyAllowlist(fakeTools)).toEqual(["get_sales_summary", "list_orders"]);
    expect(connectorCases(mixed, fakeTools)).toEqual({
      run: [mixed[0]],
      refused: ["wr", "no"],
    });

    const table = resultsTable(
      "Unit eval run",
      [score(mixed[0]!, { tool: "list_orders", args: {}, stopReason: "tool_use" }, fakeTools)],
      { Model: "claude-opus-5-5" },
    );
    expect(table).toContain("# Unit eval run");
    expect(table).toContain("- **Passed:** 1 of 1");
    expect(table).toContain("| ro | List orders please | list_orders | list_orders | ✅ | ✅ | ✅ | **pass** |");
  });
});
