import { z } from "zod";
import { type TenantQuery, type TenantRoute, forTenant } from "../db/client";
import { readThrough } from "../tenant/cache";
import type { FiscalYearInfo } from "../contracts/common";
import { fiscalYearLabel, fiscalYearOf, fiscalYearRange, todayIn } from "./fiscal";

// A nonprofit's settings (org_settings in Neon), read through the per-company
// KV cache (src/tenant/cache.ts, key org:<orgId>:settings). A company with no
// row uses the defaults, so a new nonprofit needs no setup. v1 has no tool
// that changes them: the director asks, and the seed script or a migration
// sets them (NOTES.md, known limits).

export const settingsSchema = z.object({
  timezone: z.string(),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  currency: z.string().regex(/^[A-Z]{3}$/),
  minGroupSize: z.number().int().min(5).max(20),
});

export type OrgSettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: OrgSettings = { timezone: "America/New_York", fiscalYearStartMonth: 7, currency: "USD", minGroupSize: 5 };

export const SETTINGS_SQL = `
  SELECT s.timezone, s.fiscal_year_start_month::int AS fiscal_year_start_month, s.currency, s.min_group_size::int AS min_group_size
    FROM org_settings AS s
   WHERE s.org_id = $1`;

/** Read the settings inside a transaction that is already open. */
export async function loadSettings(query: TenantQuery): Promise<OrgSettings> {
  const row = (await query<{ timezone: string; fiscal_year_start_month: number; currency: string; min_group_size: number }>(SETTINGS_SQL))[0];
  if (!row) return DEFAULT_SETTINGS;
  return { timezone: row.timezone, fiscalYearStartMonth: row.fiscal_year_start_month, currency: row.currency, minGroupSize: row.min_group_size };
}

/** The caller's company's settings, from KV when cached, else Neon. */
export async function readSettings(tenant: TenantRoute): Promise<OrgSettings> {
  const { value } = await readThrough(tenant, "settings", settingsSchema, () => forTenant(tenant, (query) => loadSettings(query)));
  return value;
}

/** Everything a tool needs to know about "now" for this company. */
export type Today = { settings: OrgSettings; today: string; currentFiscalYear: number };

export function todayFor(settings: OrgSettings, now: Date = new Date()): Today {
  const today = todayIn(settings.timezone, now);
  return { settings, today, currentFiscalYear: fiscalYearOf(today, settings.fiscalYearStartMonth) };
}

/** The fiscal year block every answer about a year carries. */
export function fiscalYearInfo(year: number, now: Today): FiscalYearInfo {
  const start = now.settings.fiscalYearStartMonth;
  return { year, label: fiscalYearLabel(year, start), ...fiscalYearRange(year, start), isCurrent: year === now.currentFiscalYear };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The definition of a fiscal year, in the company's words. */
export function fiscalYearDefinition(now: Today): string {
  const start = now.settings.fiscalYearStartMonth;
  const label = fiscalYearLabel(now.currentFiscalYear, start);
  return (
    `Fiscal years run ${MONTH_NAMES[start - 1]} to ${MONTH_NAMES[(start + 10) % 12]} and are named by the year they end in: ` +
    `${label.replace(/ \((.*)\)$/, " is $1")}, and "this year" means FY${now.currentFiscalYear}.`
  );
}
