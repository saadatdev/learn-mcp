import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readSettings, settingsSchema, writeSettings } from "../company/settings";
import { confirmDestructive, confirmationTokenField } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { refuseUnlessAdmin } from "./admin-only";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// The company's own settings: reporting currency, the month its fiscal year
// starts, and the order total that counts as a large sale. Everyone in the
// company may read them; only admins may change them. Neither tool takes a
// company: it is always the one this connection signed in to.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describe(settings: z.infer<typeof settingsSchema>): string {
  const threshold = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(settings.salesThreshold);
  return (
    `currency ${settings.currency}, fiscal year starting in ${MONTHS[settings.fiscalYearStart - 1]}, ` +
    `large sales from ${settings.currency} ${threshold}`
  );
}

export function registerGetCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Show my company's settings",
      description:
        "Show the signed-in company's settings: the currency it reports in, the month its fiscal year starts " +
        "(1 = January ... 12 = December) and the order total at or above which a sale counts as large. A company " +
        "that never changed them uses the defaults (PKR, July, 0). Anyone in the company may read them. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: settingsSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors("get_company_settings", "Try once more; if it fails again, tell the user settings can't be read right now.", async () => {
      const { settings } = await readSettings(tenant);
      const text = `${settings.customised ? "Company settings" : "Company settings (the defaults, never changed)"}: ${describe(settings)}.`;
      return { content: [{ type: "text" as const, text }], structuredContent: settings };
    }),
  );
}

const changeSchema = z.object({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code such as PKR, USD or AED.")
    .optional()
    .describe("New reporting currency, a three-letter ISO 4217 code such as PKR, USD or AED."),
  fiscalYearStart: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe("New fiscal year start month: 1 = January ... 12 = December."),
  salesThreshold: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .multipleOf(0.01)
    .optional()
    .describe("New large-sale threshold: an order total at or above this counts as large, in the company's currency."),
  // Step 16: the two-call confirmation, for clients without elicitation.
  confirmationToken: confirmationTokenField,
});

export function registerUpdateCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Change my company's settings (admins only)",
      description:
        "Change one or more of the signed-in company's settings: currency (ISO 4217 code), fiscalYearStart " +
        "(month 1-12) and salesThreshold (the order total that counts as a large sale). Give only the fields to " +
        "change; the others stay as they are. Only company admins may use it; anyone else gets a 403 Forbidden " +
        "error and nothing changes. It replaces the old values, so the server asks the user to type UPDATE to confirm " +
        "(clients without forms get a confirmationToken to send back). " +
        "Changing the currency relabels amounts only: it converts nothing.",
      inputSchema: changeSchema,
      outputSchema: settingsSchema,
      // It overwrites the old values (destructive), and repeating the same
      // change leaves the same result (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "update_company_settings",
      "The settings may not have changed: call get_company_settings to check before trying again.",
      limitWrites(tenant, "update_company_settings", async (change: z.infer<typeof changeSchema>, ctx: ServerContext) => {
        const refusal = await refuseUnlessAdmin(tenant, "update_company_settings", "change its settings");
        if (refusal) return refusal;
        if (change.currency === undefined && change.fiscalYearStart === undefined && change.salesThreshold === undefined) {
          return toolError("Nothing to change: give at least one of currency, fiscalYearStart or salesThreshold.");
        }
        // Step 16: show the old and new values, and have the user type UPDATE.
        const { settings: before } = await readSettings(tenant);
        const changes = [
          change.currency !== undefined && `currency ${before.currency} → ${change.currency}`,
          change.fiscalYearStart !== undefined && `fiscal year start month ${before.fiscalYearStart} → ${change.fiscalYearStart}`,
          change.salesThreshold !== undefined && `large-sale threshold ${before.salesThreshold} → ${change.salesThreshold}`,
        ].filter(Boolean);
        const confirmed = await confirmDestructive(ctx, tenant, {
          tool: "update_company_settings",
          args: change,
          action: `Change the company's settings: ${changes.join("; ")}. The old values are replaced (changing the currency converts no amounts).`,
          word: "UPDATE",
        });
        if (!confirmed.ok) return confirmed.result;
        const { confirmationToken: _token, ...values } = change;
        const settings = await writeSettings(tenant, tenant.userId, values);
        return {
          content: [{ type: "text" as const, text: `Saved. Company settings are now: ${describe(settings)}.` }],
          structuredContent: settings,
        };
      }),
    ),
  );
}
