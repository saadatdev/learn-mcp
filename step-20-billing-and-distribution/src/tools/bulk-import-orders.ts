import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { IMPORT_BATCH_SIZE, IMPORT_COLUMNS, MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, readImportCsv } from "../imports/csv";
import { IMPORTERS } from "../imports/messages";
import { startImport } from "../imports/start";
import { refuseUnlessImportsAllowed } from "../billing/meter";
import { type TenantContext, currentRole } from "../tenant/context";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Step 12: many orders at once, in the background. The tool only checks the
// CSV's shape, records the import and queues its rows in batches of 50; it
// returns the import ID straight away. The queue consumer
// (src/imports/consumer.ts) writes the orders, and get_import_status reports
// how far it got and which rows failed.

const inputSchema = z.object({
  csv: z
    .string()
    .min(1)
    .max(MAX_IMPORT_CHARS)
    .describe(
      `The orders as CSV text, header first: ${IMPORT_COLUMNS.join(",")} (any order, any case). One row is one order of ` +
        "one product: order_date as YYYY-MM-DD, the customer's email as the company has it, the product's exact " +
        "catalog name (quote it if it contains a comma) and a whole quantity. " +
        `At most ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows and ${MAX_IMPORT_CHARS.toLocaleString("en-US")} characters. ` +
        "Pass the user's CSV exactly as given; don't fix or drop rows yourself: bad rows are reported with reasons.",
    ),
  label: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional: a short name for this import, such as the file's name, shown by get_import_status."),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  importId: z.uuid().describe("Pass this to get_import_status to follow the import."),
  status: z.literal("queued"),
  totalRows: z.number().int(),
  batches: z.number().int(),
  label: z.string().nullable(),
  nextStep: z.string(),
});
type Output = z.infer<typeof outputSchema>;

/** The handler for one caller. Exported so tests can call it for a user removed after /mcp let them in. */
export function bulkImportOrdersHandler(tenant: TenantContext, queue?: Queue) {
  return withToolErrors(
    "bulk_import_orders",
    "The import may not have started. Call get_import_status (no importId) to see your newest import before trying again, so it isn't imported twice.",
    // Counts as one write against the caller's rate limit (step 11), first.
    limitWrites(tenant, "bulk_import_orders", async ({ csv, label }: Input) => {
      const read = readImportCsv(csv);
      if (!read.ok) return toolError(`${read.message} Fix the CSV and call bulk_import_orders again.`);

      // Admins only, re-checked against D1 right before anything is recorded.
      const role = await currentRole(tenant.orgId, tenant.userId);
      if (role === null || !IMPORTERS.includes(role)) {
        return toolError(
          "Only company admins can import orders, and you aren't one (or are no longer a member). Nothing was imported. " +
            "Ask an admin to run the import, or use create_order for a single order.",
        );
      }
      // Step 20: bulk imports are a paid-plan feature.
      const notInPlan = await refuseUnlessImportsAllowed(tenant);
      if (notInPlan) return notInPlan;

      const started = await startImport(tenant, read.rows, label ?? null, queue);
      if (!started.ok) return toolError(started.message);

      const output: Output = {
        importId: started.importId,
        status: "queued",
        totalRows: started.totalRows,
        batches: started.batches,
        label: label ?? null,
        nextStep:
          "The rows are being imported in the background. Call get_import_status with this importId in a few seconds, " +
          "and again until finished is true, then tell the user how many orders were imported and which rows failed and why.",
      };
      const text =
        `Import ${started.importId}${label ? ` ("${label}")` : ""} queued: ${started.totalRows} row${started.totalRows === 1 ? "" : "s"} ` +
        `in ${started.batches} batch${started.batches === 1 ? "" : "es"}. Nothing is imported yet. ${output.nextStep}`;
      return { content: [{ type: "text" as const, text }], structuredContent: output };
    }),
  );
}

export function registerBulkImportOrders(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Import many orders at once from CSV text, in the background, for the signed-in company. Admins only. " +
        `Header: ${IMPORT_COLUMNS.join(",")}; each row becomes one order of one product, priced at the catalog price ` +
        `(the CSV can't set prices). Up to ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows, processed in batches of ` +
        `${IMPORT_BATCH_SIZE}. It returns an importId at once, before any order is written; then call get_import_status ` +
        "until it is finished. Rows that can't be imported (unknown customer or product, bad date or quantity) are " +
        "skipped and reported with a reason; the other rows are still imported. Use it when the user gives several " +
        "orders as a CSV or table and asks to import or upload them; for one order use create_order. Each call starts " +
        "a new import, so calling twice with the same CSV imports the orders twice: if unsure whether an import started, " +
        "call get_import_status first.",
      inputSchema,
      outputSchema,
      // Adds orders, never changes or removes any (not destructive); calling again adds them again (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    bulkImportOrdersHandler(tenant),
  );
}
