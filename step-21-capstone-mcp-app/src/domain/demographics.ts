import type { TenantQuery } from "../db/client";

// Who the programs reach, as totals only (demographic_counts). Read by the
// demographics tool and nothing else; explore_data can't see this table.
// Every count leaves this module raw and is suppressed by the tool
// (src/domain/privacy.ts) before it is returned.

export const DIMENSIONS = ["grade_band", "borough", "gender", "race_ethnicity", "lunch_eligibility", "home_language"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const DIMENSION_LABELS: Record<Dimension, string> = {
  grade_band: "Grade band",
  borough: "Borough where the child lives",
  gender: "Gender (as reported by families)",
  race_ethnicity: "Race and ethnicity (as reported by families)",
  lunch_eligibility: "Free or reduced-price lunch eligibility",
  home_language: "Language spoken at home",
};

export type DemographicRow = { category: string; children: number };

/**
 * Children per category, for one fiscal year ($2), one dimension ($3) and
 * one program ($4) or all programs together ($4 NULL: the org-wide rows,
 * where each child counts once however many programs they joined).
 */
export const DEMOGRAPHICS_SQL = `
  SELECT d.category, d.children::int AS children
    FROM demographic_counts AS d
   WHERE d.org_id = $1 AND d.fiscal_year = $2::int AND d.dimension = $3::text
     AND d.program_id IS NOT DISTINCT FROM $4::int
   ORDER BY d.children DESC, d.category`;

export async function demographicCounts(query: TenantQuery, fiscalYear: number, dimension: Dimension, programId: number | null): Promise<DemographicRow[]> {
  return query<DemographicRow>(DEMOGRAPHICS_SQL, [fiscalYear, dimension, programId]);
}

/**
 * Unique children across ALL programs for a year: the org-wide grade-band
 * rows added up (every child has exactly one grade band). Null when the
 * year's demographics haven't been loaded.
 */
export const CHILDREN_ALL_PROGRAMS_SQL = `
  SELECT sum(d.children)::int AS children
    FROM demographic_counts AS d
   WHERE d.org_id = $1 AND d.fiscal_year = $2::int AND d.dimension = 'grade_band' AND d.program_id IS NULL`;

export async function childrenAllPrograms(query: TenantQuery, fiscalYear: number): Promise<number | null> {
  return (await query<{ children: number | null }>(CHILDREN_ALL_PROGRAMS_SQL, [fiscalYear]))[0]?.children ?? null;
}
