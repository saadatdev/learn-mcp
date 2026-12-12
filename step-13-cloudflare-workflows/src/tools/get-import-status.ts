import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { IMPORT_COUNTS_SQL, IMPORT_FAILURES_SQL, IMPORT_FAILURE_KINDS_SQL, IMPORT_FOR_USER_SQL } from "../imports/sql";
import type { TenantContext } from "../tenant/context";
import { toolError, withToolErrors } from "./errors";

// Step 12: how far a bulk import has got. Read-only, and only ever the
// signed-in user's own imports in their own company. The answer stays small
// however many rows failed: the first few failures with their reasons, plus
// counts by kind when there are more.

/** Failed rows listed one by one; beyond this they are only counted by kind. */
export const MAX_LISTED_FAILURES = 10;

const inputSchema = z.object({
  importId: z
    .uuid()
    .optional()
    .describe("The importId bulk_import_orders returned. Leave it out for your most recent import."),
});
type Input = z.infer<typeof inputSchema>;

const STATUSES = ["queued", "running", "finished", "refused", "failed"] as const;

const outputSchema = z.object({
  importId: z.string(),
  label: z.string().nullable(),
  status: z.enum(STATUSES),
  finished: z.boolean().describe("True once nothing more will happen to this import (finished, refused or failed)."),
  totalRows: z.number().int(),
  imported: z.number().int(),
  failed: z.number().int(),
  notProcessed: z.number().int().describe("Rows with no outcome yet (or never, if the import was refused or failed)."),
  reason: z.string().nullable().describe("Why the import was refused or failed, if it was."),
  failures: z.array(z.object({ row: z.number().int().describe("The row's line in the CSV (the header is line 1)."), reason: z.string() })),
  moreFailures: z.number().int().describe("Failed rows not listed in failures."),
  failuresByKind: z.array(z.object({ kind: z.string(), rows: z.number().int() })),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
type Output = z.infer<typeof outputSchema>;

type ImportRow = {
  import_id: string;
  label: string | null;
  status: (typeof STATUSES)[number];
  total_rows: number;
  reason: string | null;
  created_at: string;
  finished_at: string | null;
};

/** The caller's import (the newest if no ID), or null. Exported for the tests. */
export async function importStatus(tenant: TenantContext, importId: string | undefined): Promise<Output | null> {
  return forTenant(tenant, async (query) => {
    const [found] = await query<ImportRow>(IMPORT_FOR_USER_SQL, [tenant.userId, importId ?? null]);
    if (!found) return null;
    const [counts] = (await query<{ imported: number; failed: number }>(IMPORT_COUNTS_SQL, [found.import_id])) as [{ imported: number; failed: number }];
    const failures = counts.failed ? await query<{ row_no: number; reason: string }>(IMPORT_FAILURES_SQL, [found.import_id, MAX_LISTED_FAILURES]) : [];
    const kinds = counts.failed ? await query<{ kind: string; rows: number }>(IMPORT_FAILURE_KINDS_SQL, [found.import_id]) : [];
    return {
      importId: found.import_id,
      label: found.label,
      status: found.status,
      finished: found.status === "finished" || found.status === "refused" || found.status === "failed",
      totalRows: found.total_rows,
      imported: counts.imported,
      failed: counts.failed,
      notProcessed: Math.max(0, found.total_rows - counts.imported - counts.failed),
      reason: found.reason,
      failures: failures.map((f) => ({ row: f.row_no, reason: f.reason })),
      moreFailures: Math.max(0, counts.failed - failures.length),
      failuresByKind: kinds,
      startedAt: found.created_at,
      finishedAt: found.finished_at,
    };
  });
}

/** One line a person can read, with the failures that matter. */
function summary(s: Output): string {
  const name = s.label ? `"${s.label}" (${s.importId})` : s.importId;
  const counts = `${s.imported} of ${s.totalRows} row${s.totalRows === 1 ? "" : "s"} imported, ${s.failed} failed`;
  const head =
    s.status === "queued"
      ? `Import ${name} is queued: nothing processed yet. Check again in a few seconds.`
      : s.status === "running"
        ? `Import ${name} is running: ${counts}, ${s.notProcessed} still to process. Check again in a few seconds.`
        : s.status === "finished"
          ? `Import ${name} is finished: ${counts}.`
          : `Import ${name} was ${s.status}: ${counts}, ${s.notProcessed} not processed. ${s.reason ?? ""}`.trim();
  const listed = s.failures.map((f) => `Row ${f.row}: ${f.reason}`).join(" ");
  const more = s.moreFailures ? ` …and ${s.moreFailures} more failed rows (${s.failuresByKind.map((k) => `${k.kind}: ${k.rows}`).join(", ")}).` : "";
  return [head, listed ? `Failed rows: ${listed}${more}` : ""].filter(Boolean).join(" ");
}

export function registerGetImportStatus(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Show how far one of the signed-in user's bulk order imports has got: its status (queued, running, finished, " +
        "refused or failed), how many rows were imported and how many failed, the first failed rows with the reason " +
        `for each (up to ${MAX_LISTED_FAILURES}, then counts by kind), and whether it is finished. Pass the importId ` +
        "from bulk_import_orders, or nothing for the user's most recent import. While finished is false, call it again " +
        "after a few seconds. Only the user's own imports in their company are visible. Read-only.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "get_import_status",
      "Nothing was changed. Try again in a moment; the import itself carries on in the background.",
      async ({ importId }: Input) => {
        const status = await importStatus(tenant, importId);
        if (!status) {
          return toolError(
            importId
              ? `No import with the ID ${importId} among your imports in this company. Check the ID bulk_import_orders returned, or leave importId out for your newest import.`
              : "You haven't started any order imports in this company yet. Use bulk_import_orders to start one.",
          );
        }
        return { content: [{ type: "text" as const, text: summary(status) }], structuredContent: status };
      },
    ),
  );
}
