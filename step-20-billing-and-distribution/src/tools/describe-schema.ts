import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { type Design, describeTables } from "../sales/schema";
import { withToolErrors } from "./errors";

// Lets the model explain the database: tables, columns, keys and constraints
// read live from Postgres's catalog, plus how many rows the caller's company
// has in each. The design is the same for every company; the counts are not.

const outputSchema = z.object({
  design: z.enum(["normalized", "flat", "both"]),
  notes: z.array(z.string()).describe("How the design keeps each company's data apart, and the one copy kept on purpose."),
  tables: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
      companyRowCount: z.number().int().describe("How many rows the signed-in company has in this table."),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean(), description: z.string().nullable() })),
      primaryKey: z.array(z.string()),
      foreignKeys: z.array(z.object({ columns: z.array(z.string()), references: z.object({ table: z.string(), columns: z.array(z.string()) }) })),
      unique: z.array(z.array(z.string())).describe("Column sets that must be unique (within a company, since each starts with org_id)."),
      checks: z.array(z.string()).describe("CHECK constraints, as Postgres prints them."),
    }),
  ),
});

const NOTES = [
  "Every row belongs to one company (org_id). Every primary key starts with org_id, and every foreign key includes it, so a row can only refer to rows of its own company.",
  "order_items.unit_price is a copy of the product's price on the day of the sale, kept on purpose: changing products.list_price never changes a past order.",
  "staging.flat_sales is the old spreadsheet the normalized tables were built from (first, second and third normal form); it is kept to compare designs.",
];

export function registerDescribeSchema(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the sales database is designed: its tables, columns, primary keys, foreign keys, unique and " +
        "check constraints, and how many rows the signed-in company has in each table. Use it when the user asks how " +
        "the data is organised, what a table or column means, how tables relate (for an ER diagram), or how one " +
        "company's data is kept apart from another's. design 'normalized' (the default) covers the five tables the " +
        "questions use; 'flat' the old one-sheet spreadsheet; 'both' all six. Changes nothing.",
      inputSchema: z.object({
        design: z
          .enum(["normalized", "flat", "both"])
          .default("normalized")
          .describe("Which design to describe: the normalized tables, the old flat spreadsheet, or both."),
      }),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "describe_schema",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ design }: { design: Design }) => {
        // One read-only transaction for the caller's company: the catalog
        // queries read the design, and the row counts read only the caller's
        // rows (org_id = $1).
        const tables = await forTenant(tenant, (query, catalog) => describeTables(query, catalog, design));
        const text =
          `The ${design === "both" ? "normalized and flat designs have" : `${design} design has`} ${tables.length} ` +
          `table${tables.length === 1 ? "" : "s"}: ` +
          tables.map((t) => `${t.name} (key ${t.primaryKey.join(", ")}; ${t.companyRowCount} rows for this company)`).join("; ") +
          ".";
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { design, notes: NOTES, tables },
        };
      },
    ),
  );
}
