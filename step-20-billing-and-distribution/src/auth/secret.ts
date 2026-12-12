// BETTER_AUTH_SECRET signs session cookies and the signed sign-in query, and
// encrypts the token-signing keys stored in D1. Anyone who knows it can forge
// a session, so a weak one is as bad as none.
//
// Better Auth refuses a missing secret, but only warns about a short one, and
// its check for the built-in default secret depends on NODE_ENV, which a
// Worker doesn't set. So the Worker checks for itself and refuses to start
// with a secret that is short or a known placeholder: fail closed.

/** Values that are public, so never a real secret. */
const KNOWN_PLACEHOLDERS = new Set([
  // .dev.vars.example
  "replace-with-a-long-random-string",
  // Better Auth's built-in default
  "better-auth-secret-12345678901234567890",
  // .dev.vars.example (step 16)
  "replace-with-another-long-random-string",
]);

/** Shorter than this is too easy to guess (Better Auth recommends 32 characters or more). */
export const MIN_SECRET_LENGTH = 32;

/** Return the secret if it is usable, or throw an error that says how to fix it. */
export function requireStrongSecret(secret: string | undefined, name = "BETTER_AUTH_SECRET"): string {
  // Step 16: the same rules for CONFIRM_SECRET, which seals confirmations (src/security/confirm.ts).
  const fix =
    `Generate one with \`npx auth secret\` and set it with \`npx cf workers secrets update ${name}\` ` +
    "(deployed) or in .dev.vars (local).";
  if (!secret) throw new Error(`${name} is not set. ${fix}`);
  if (KNOWN_PLACEHOLDERS.has(secret.trim())) throw new Error(`${name} is still a placeholder. ${fix}`);
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`${name} is too short (fewer than ${MIN_SECRET_LENGTH} characters). ${fix}`);
  }
  return secret;
}
