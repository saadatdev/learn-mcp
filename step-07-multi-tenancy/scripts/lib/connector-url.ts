// Builds the connector role's connection string from the owner's, so the
// connector's password is written down in exactly one place (.env.neon) and a
// full connection string never has to be typed into a terminal or a file.
// Runs in Node (scripts, vitest.config.ts, the test setup), never in the Worker.

/** The role the Worker uses. Created by db/migrations/0005_connector_role.sql. */
export const CONNECTOR_ROLE = "mcp_connector";

/** Neon wants at least 60 bits of entropy; 16 random base64url characters are 96. */
const MIN_PASSWORD_LENGTH = 16;

export class ConnectorUrlError extends Error {}

/**
 * Check a connector password without ever showing it. `name` is the variable
 * it came from, so the message can say what to fix.
 */
export function checkConnectorPassword(password: string | undefined, name: string): string {
  if (!password) throw new ConnectorUrlError(`${name} is not set in .env.neon.`);
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ConnectorUrlError(`${name} is shorter than ${MIN_PASSWORD_LENGTH} characters; Neon needs a strong password.`);
  }
  return password;
}

/**
 * The same host and database as `ownerUrl` (a branch's DIRECT string), logged
 * in as the connector role. With `tlsInUrl: false` the query string is
 * dropped: Hyperdrive takes its TLS settings from its own flags (--sslmode,
 * --ca-certificate-id), not from the URL.
 */
export function connectorUrl(ownerUrl: string, password: string, { tlsInUrl = true } = {}): string {
  const url = new URL(ownerUrl);
  if (url.hostname.includes("-pooler.")) {
    throw new ConnectorUrlError("Build the connector string from a DIRECT connection string (no -pooler in the host).");
  }
  url.username = CONNECTOR_ROLE;
  // The URL class percent-encodes anything a password needs escaped.
  url.password = password;
  if (!tlsInUrl) url.search = "";
  return url.href;
}

/** Replace every form of a secret in `text` with ***, before it is printed. */
export function mask(text: string, secret: string): string {
  return [secret, encodeURIComponent(secret)].reduce((out, form) => (form ? out.split(form).join("***") : out), text);
}
