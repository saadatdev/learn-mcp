import { env } from "cloudflare:workers";

// Step 17: the ONE place in the Worker that writes to the logs. Every other
// module calls log.info / log.warn / log.error with a record; nothing else
// calls console.* (scripts/check-architecture.sh enforces it). One place means
// one set of rules for what may be logged, and one place to fix if a rule is
// broken.
//
// Every line is one JSON object: { "event": "<what happened>", ...fields }.
// Workers Logs stores it as structured data, so a field can be searched and
// counted (`npx cf o11y telemetry query`, or the dashboard's query builder),
// and it attaches the invocation's trace ID itself, so a line can be followed
// to its trace.
//
// What is never logged, whatever a caller passes:
//   * secrets: a field whose NAME looks like a secret (password, secret,
//     token, authorization, cookie, api key, connection string, credential,
//     signature, requestState) is replaced by "[redacted]", whatever its value;
//   * credentials inside text: a URL's user:password@, a JWT, a "Bearer ..."
//     header value, and the Worker's own secret values if they ever appear;
//   * full personal data: an email address is cut to its first character and
//     its domain (a***@example.com), enough to tell two apart in a log, not
//     enough to contact anyone. Free text people wrote (customer names, notes,
//     CSV rows) must not be passed in at all: log IDs and counts instead.
// Long strings are cut to MAX_STRING, deep objects to MAX_DEPTH, and long
// arrays to MAX_ITEMS, so one log line can never grow without bound.

/** What a log line must say: which kind of event it is. Every other field is free, and redacted. */
export type LogRecord = { event: string } & Record<string, unknown>;

const MAX_STRING = 1_000;
const MAX_DEPTH = 6;
const MAX_ITEMS = 50;

/** Field names whose values are never written, whatever they hold. */
// "passw(or)d", not "pass": a count named "passed" or a "bypass" flag is not a secret.
const SECRET_FIELD = /passw(or)?d|passphrase|^pass$|secret|token|authori[sz]ation|cookie|api[-_]?key|connection[-_]?string|credential|signature|requeststate/i;

/** user:password@ in any URL (postgres://, https://, ...). */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
/** A JSON Web Token: three base64url parts, the first starting {"... */
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
/** An Authorization header value. */
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
/** An email address; group 1 keeps the first character, group 2 the domain. */
const EMAIL = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

/** The Worker's secrets, read only so that their values can be removed from log text. */
function secretValues(): string[] {
  const vars = env as unknown as Record<string, unknown>;
  // Only long values: a short one could match ordinary text by accident.
  // Step 20: the Stripe keys too, when they are set (src/billing/stripe.ts).
  return ["BETTER_AUTH_SECRET", "CONFIRM_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"].map((name) => vars[name]).filter((v): v is string => typeof v === "string" && v.length >= 16);
}

/** Remove credentials and personal data from one piece of text, then cap its length. */
export function scrubText(text: string): string {
  let out = text.replace(URL_CREDENTIALS, "$1[redacted]@").replace(JWT, "[redacted-jwt]").replace(BEARER, "Bearer [redacted]").replace(EMAIL, "$1***@$2");
  for (const secret of secretValues()) out = out.split(secret).join("[redacted-secret]");
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…[${out.length - MAX_STRING} more]` : out;
}

/** A copy of `value` that is safe to log (see the rules at the top). */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return "[too deep]";
  if (value instanceof Error) {
    // The name and the scrubbed message; a stack names files, not data.
    return { name: value.name, message: scrubText(value.message), stack: value.stack ? scrubText(value.stack) : undefined };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => redact(item, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `[${value.length - MAX_ITEMS} more]`] : items;
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    out[key] = SECRET_FIELD.test(key) ? "[redacted]" : redact(field, depth + 1);
  }
  return out;
}

/** One log line, as the Worker writes it. Exported so tests can check a record without spying on console. */
export function logLine(record: LogRecord): string {
  return JSON.stringify(redact(record));
}

// The console method sets the line's level in Workers Logs (log = info).
export const log = {
  info(record: LogRecord): void {
    console.log(logLine(record));
  },
  warn(record: LogRecord): void {
    console.warn(logLine(record));
  },
  error(record: LogRecord): void {
    console.error(logLine(record));
  },
};
