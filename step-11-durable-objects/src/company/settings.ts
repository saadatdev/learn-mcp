import { z } from "zod";
import { type TenantRoute, forTenant } from "../db/client";
import { forget, readThrough } from "../tenant/cache";

// Per-company settings: stored in Neon (public.company_settings, migration
// 0007, under row-level security) and cached in KV under org:<orgId>:settings.
// Like the sales SQL, every query takes the company as $1 from forTenant(),
// never from the model.

/** What a company gets until an admin changes something. Must match the column defaults in 0007. */
export const DEFAULT_SETTINGS = { currency: "PKR", fiscalYearStart: 7, salesThreshold: 0 } as const;

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code the company reports in, e.g. PKR or USD."),
  fiscalYearStart: z.number().int().min(1).max(12).describe("The month the fiscal year starts: 1 = January ... 12 = December."),
  salesThreshold: z.number().min(0).describe("Order total at or above which a sale counts as large, in the company's currency."),
  customised: z.boolean().describe("False while the company still uses the defaults."),
  updatedAt: z.string().nullable().describe("When an admin last changed the settings (ISO 8601, UTC), or null if never."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

/** The fields an admin may change; anything left out stays as it is. */
export type SettingsChange = Partial<Pick<CompanySettings, "currency" | "fiscalYearStart" | "salesThreshold">>;

/** The KV key part: tenantKey(ctx, "settings") -> org:<orgId>:settings. */
export const SETTINGS_CACHE_PART = "settings";

export const SETTINGS_SQL = `
  SELECT s.currency, s.fiscal_year_start, s.sales_threshold::text AS sales_threshold, s.updated_at
    FROM company_settings AS s
   WHERE s.org_id = $1`;

// One statement, so a partial change can't race another: a new row takes the
// defaults for anything not given; an existing row keeps what isn't given.
// $2..$4 are NULL for "unchanged"; $5 is the admin's user ID.
export const UPSERT_SETTINGS_SQL = `
  INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by, updated_at)
  VALUES ($1, COALESCE($2::text, '${DEFAULT_SETTINGS.currency}'), COALESCE($3::smallint, ${DEFAULT_SETTINGS.fiscalYearStart}),
          COALESCE($4::numeric, ${DEFAULT_SETTINGS.salesThreshold}), $5, now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency          = COALESCE($2::text, company_settings.currency),
    fiscal_year_start = COALESCE($3::smallint, company_settings.fiscal_year_start),
    sales_threshold   = COALESCE($4::numeric, company_settings.sales_threshold),
    updated_by        = $5,
    updated_at        = now()
  RETURNING currency, fiscal_year_start, sales_threshold::text AS sales_threshold, updated_at`;

type SettingsRow = { currency: string; fiscal_year_start: number; sales_threshold: string; updated_at: Date | string };

function fromRow(row: SettingsRow | undefined): CompanySettings {
  if (!row) return { ...DEFAULT_SETTINGS, customised: false, updatedAt: null };
  return {
    currency: row.currency,
    fiscalYearStart: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
    customised: true,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** The company's settings: from KV if cached, else from its database (then cached). */
export async function readSettings(tenant: TenantRoute): Promise<{ settings: CompanySettings; cached: boolean }> {
  const { value, cached } = await readThrough(tenant, SETTINGS_CACHE_PART, settingsSchema, () =>
    forTenant(tenant, async (query) => fromRow((await query<SettingsRow>(SETTINGS_SQL))[0])),
  );
  return { settings: value, cached };
}

/** Change the company's settings in its database, then clear the cached copy. The caller checks the role. */
export async function writeSettings(tenant: TenantRoute, userId: string, change: SettingsChange): Promise<CompanySettings> {
  const settings = await forTenant(
    tenant,
    async (query) =>
      fromRow(
        (
          await query<SettingsRow>(UPSERT_SETTINGS_SQL, [
            change.currency ?? null,
            change.fiscalYearStart ?? null,
            change.salesThreshold ?? null,
            userId,
          ])
        )[0],
      ),
    { write: true },
  );
  // After the commit: a reader between the commit and this delete may still
  // see the old copy, but never after it.
  await forget(tenant, SETTINGS_CACHE_PART);
  return settings;
}
