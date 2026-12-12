import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { embed } from "../search/embed";
import { splitRules } from "../search/passages";
import { DOCUMENT_VERSION_SQL, replaceDocument } from "../search/sql";
import { toPgVector } from "../search/vectors";
import { confirmDestructive, confirmationTokenField } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { refuseUnlessAdmin } from "./admin-only";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Add a sales policy document, or replace one, for the signed-in company
// (step 8, admins only).
//
//   text ──splitRules──> one passage per numbered rule ──embed (AI binding)──>
//   ONE forTenant transaction: upsert the document (version + 1), delete its
//   old passages, insert the new ones.
//
// The embedding happens BEFORE the transaction opens, so a slow model call
// never holds a database connection. Inside the transaction a reader sees the
// old version or the new one, never half of each. The company comes from the
// token; the admin's role is re-read from D1 right before anything changes.

/** The most a document may hold. Bigger ones should be split into several documents. */
export const MAX_DOCUMENT_CHARACTERS = 10_000;
export const MAX_RULES = 40;
/** One rule is one passage; a rule longer than this is several rules run together. */
export const MAX_RULE_CHARACTERS = 1_000;

const inputSchema = z.object({
  documentId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "A document ID is up to 40 lower-case letters, digits and dashes, such as 'discounts' or 'delivery-terms'.")
    .describe("A short ID for the document, such as 'discounts'. Using an existing ID replaces that document."),
  title: z
    .string()
    .trim()
    .min(1)
    .max(100, "Keep the title under 100 characters.")
    .optional()
    .describe("The document's title, such as 'Discount policy'. If left out, the text's first '# ' heading is used."),
  text: z
    .string()
    // A hard cap on what is accepted at all; the real limits are checked below with a clearer message.
    .max(100_000, `The document is far too large: keep it under ${MAX_DOCUMENT_CHARACTERS.toLocaleString("en-US")} characters.`)
    .describe(
      `The policy as numbered rules, one per line ('1. ...', '2. ...'), optionally under a '# Title' heading. Up to ${MAX_RULES} ` +
        `rules and ${MAX_DOCUMENT_CHARACTERS.toLocaleString("en-US")} characters.`,
    ),
  // Step 16: the two-call confirmation of a replace, for clients without elicitation.
  confirmationToken: confirmationTokenField,
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  document: z.string(),
  title: z.string(),
  version: z.number().int().describe("1 for a new document; higher when it replaced an earlier version."),
  replaced: z.boolean().describe("true when an earlier version of this document was replaced."),
  passages: z.array(z.object({ line: z.number().int(), text: z.string() })).describe("The rules stored, one passage each, with their lines."),
  model: z.string().describe("The embeddings model the passages were embedded with."),
});

export function registerAddPolicyDocument(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace one of my company's sales policies (admins only)",
      description:
        "Store a sales policy document for the signed-in company so search_sales_policy can find and cite its rules. " +
        "Give a short documentId, a title and the text as numbered rules ('1. ...'); each rule becomes one searchable " +
        "passage with its line number. Using an existing documentId REPLACES that document and all its rules, so the " +
        "server asks the user to type the documentId to confirm (clients without forms get a confirmationToken to send " +
        `back). Up to ${MAX_RULES} rules and ${MAX_DOCUMENT_CHARACTERS.toLocaleString("en-US")} characters. ` +
        "Only company admins may use it; anyone else gets a 403 Forbidden error and nothing changes.",
      inputSchema,
      outputSchema,
      // It replaces an earlier version (destructive); the same document twice
      // leaves the same rules (idempotent, though the version number counts up).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "add_policy_document",
      "The document may or may not have been stored: ask search_sales_policy about one of its rules to check before trying again.",
      limitWrites(tenant, "add_policy_document", async (input: Input, ctx: ServerContext) => {
        const { documentId, title, text } = input;
        // Re-read from D1 right before acting: a member, or an admin demoted since the token was issued, is refused.
        const refusal = await refuseUnlessAdmin(tenant, "add_policy_document", "add or replace its sales policies");
        if (refusal) return refusal;

        if (text.length > MAX_DOCUMENT_CHARACTERS) {
          return toolError(
            `The document is too large: ${text.length.toLocaleString("en-US")} characters, and the limit is ` +
              `${MAX_DOCUMENT_CHARACTERS.toLocaleString("en-US")}. Nothing was stored. Split it into smaller documents ` +
              "(for example one per topic: discounts, returns, credit terms) and add each one.",
          );
        }
        const split = splitRules(text);
        const finalTitle = title ?? split.title;
        if (!finalTitle) return toolError("Give the document a title, or start the text with a '# Title' heading. Nothing was stored.");
        if (split.passages.length === 0) {
          return toolError("No numbered rules found. Write each rule on its own line as '1. ...', '2. ...', then try again. Nothing was stored.");
        }
        if (split.passages.length > MAX_RULES) {
          return toolError(
            `The document is too large: ${split.passages.length} rules, and the limit is ${MAX_RULES}. Nothing was stored. ` +
              "Split it into smaller documents and add each one.",
          );
        }
        const long = split.passages.find((p) => p.content.length > MAX_RULE_CHARACTERS);
        if (long) {
          return toolError(
            `The rule on line ${long.line} is ${long.content.length.toLocaleString("en-US")} characters; one rule may have at ` +
              `most ${MAX_RULE_CHARACTERS.toLocaleString("en-US")}. Split it into separate numbered rules. Nothing was stored.`,
          );
        }

        // Step 16: replacing an existing document is destructive, so the user types its ID to confirm.
        // A new document destroys nothing and is added straight away.
        const [existing] = await forTenant(tenant, (query) => query<{ title: string; version: number }>(DOCUMENT_VERSION_SQL, [documentId]));
        if (existing) {
          const confirmed = await confirmDestructive(ctx, tenant, {
            tool: "add_policy_document",
            args: input,
            action:
              `Replace the policy document "${documentId}" ("${existing.title}", version ${existing.version}) and ALL its rules with ` +
              `${split.passages.length} new rule${split.passages.length === 1 ? "" : "s"} titled "${finalTitle}". The old rules can't be searched any more.`,
            word: documentId,
          });
          if (!confirmed.ok) return confirmed.result;
        }

        // Embed first (a network call), then write everything in one transaction.
        const { model, vectors } = await embed(split.passages.map((p) => p.content));
        const { version } = await forTenant(
          tenant,
          (query) =>
            replaceDocument(query, {
              documentId,
              title: finalTitle,
              passages: split.passages,
              vectors: vectors.map(toPgVector),
              model,
              updatedBy: tenant.userId,
            }),
          { write: true },
        );

        const result = {
          document: documentId,
          title: finalTitle,
          version,
          replaced: version > 1,
          passages: split.passages.map((p) => ({ line: p.line, text: p.content })),
          model,
        };
        const summary =
          `${result.replaced ? `Replaced "${finalTitle}" (now version ${version})` : `Added "${finalTitle}"`} with ` +
          `${split.passages.length} rule(s), lines ${split.passages.map((p) => p.line).join(", ")}. search_sales_policy can cite them now.`;
        return { content: [{ type: "text" as const, text: summary }], structuredContent: result };
      }),
    ),
  );
}
