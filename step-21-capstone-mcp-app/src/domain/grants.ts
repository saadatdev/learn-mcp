import type { TenantQuery } from "../db/client";

// Funders, grants, deadlines and payments: the SQL behind grant_deadlines,
// grant_money, funder_history and the deadline part of todays_brief.
// Same rules as src/domain/programs.ts: fixed SQL, the company as $1 on
// every table, row-level security underneath, dates as text, money as float8.

// ---------------------------------------------------------------- funders

export type FunderRef = { funderId: number; slug: string; name: string };

export const FUNDERS_SQL = `
  SELECT f.funder_id::int AS "funderId", f.slug, f.name
    FROM funders AS f
   WHERE f.org_id = $1
   ORDER BY f.name`;

/** One funder from what the user typed (slug, full name or part of it), or the candidates. */
export async function findFunder(query: TenantQuery, text: string): Promise<{ match: FunderRef | null; candidates: FunderRef[] }> {
  const all = await query<FunderRef>(FUNDERS_SQL);
  const wanted = text.trim().toLowerCase();
  const exact = all.find((f) => f.slug === wanted || f.name.toLowerCase() === wanted);
  if (exact) return { match: exact, candidates: [exact] };
  const partial = all.filter((f) => f.name.toLowerCase().includes(wanted) || f.slug.includes(wanted));
  return partial.length === 1 ? { match: partial[0]!, candidates: partial } : { match: null, candidates: partial.length ? partial : all };
}

// ---------------------------------------------------------------- deadlines

export type DeadlineDbRow = {
  kind: string;
  due_on: string;
  submitted_on: string | null;
  note: string;
  grant: string;
  grant_status: string;
  funder: string;
};

/** Most deadlines one answer lists; the result says when there were more. */
export const MAX_DEADLINES = 60;

/**
 * Deadlines from $2 to $3 (dates), plus:
 *   $4  include ones still open from before $2 (overdue)
 *   $5  include ones already submitted (within $2 to $3)
 *   $6  one funder_id, or NULL
 * One more row than MAX_DEADLINES is read, to know whether there were more.
 */
export const DEADLINES_SQL = `
  SELECT d.kind, d.due_on::text AS due_on, d.submitted_on::text AS submitted_on, d.note,
         g.name AS grant, g.status AS grant_status, f.name AS funder
    FROM grant_deadlines AS d
    JOIN grants  AS g ON g.org_id = d.org_id AND g.grant_id = d.grant_id
    JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id
   WHERE d.org_id = $1
     AND ($6::int IS NULL OR f.funder_id = $6::int)
     AND (
           (d.submitted_on IS NULL AND d.due_on <= $3::date AND (d.due_on >= $2::date OR $4::boolean))
        OR ($5::boolean AND d.submitted_on IS NOT NULL AND d.due_on BETWEEN $2::date AND $3::date)
     )
     -- A grant the funder declined has nothing left to send.
     AND g.status <> 'declined'
   ORDER BY d.due_on, f.name, g.name
   LIMIT ${MAX_DEADLINES + 1}`;

export async function deadlinesBetween(
  query: TenantQuery,
  range: { from: string; to: string },
  options: { includeOverdue: boolean; includeSubmitted: boolean; funderId: number | null },
): Promise<DeadlineDbRow[]> {
  return query<DeadlineDbRow>(DEADLINES_SQL, [range.from, range.to, options.includeOverdue, options.includeSubmitted, options.funderId]);
}

/** Within this many days a deadline is "due soon". */
export const DUE_SOON_DAYS = 14;

// ---------------------------------------------------------------- money

export const MONEY_GROUPS = ["status", "funder", "program"] as const;
export type MoneyGroup = (typeof MONEY_GROUPS)[number];

/** The grouping columns, from a fixed list: the model picks a key, never SQL. */
const GROUP_KEY: Record<MoneyGroup, { key: string; label: string }> = {
  status: { key: "g.status", label: "g.status" },
  funder: { key: "f.slug", label: "f.name" },
  program: { key: "coalesce(pr.slug, 'general-operating')", label: "coalesce(pr.name, 'General operating support')" },
};

export type MoneyRow = {
  key: string;
  label: string;
  grants: number;
  requested: number;
  awarded: number;
  received: number;
  pending: number;
  declined: number;
  in_preparation: number;
};

/**
 * Grant money for one fiscal year ($2), grouped by status, funder or program.
 *   requested       everything asked for (every status)
 *   awarded         what funders said yes to (awarded and closed grants)
 *   received        payments recorded against those awards
 *   pending         asked for and still waiting on a decision (submitted)
 *   declined        asked for and turned down
 *   in_preparation  being drafted or still a prospect (not yet asked)
 */
export function moneySql(groupBy: MoneyGroup): string {
  const { key, label } = GROUP_KEY[groupBy];
  return `
  WITH paid AS (
    SELECT p.grant_id, sum(p.amount) AS received
      FROM grant_payments AS p
     WHERE p.org_id = $1
     GROUP BY p.grant_id
  )
  SELECT ${key} AS key, ${label} AS label,
         count(*)::int AS grants,
         coalesce(sum(g.amount_requested) FILTER (WHERE g.status NOT IN ('prospect', 'drafting')), 0)::float8 AS requested,
         coalesce(sum(g.amount_awarded)   FILTER (WHERE g.status IN ('awarded', 'closed')), 0)::float8      AS awarded,
         coalesce(sum(paid.received)      FILTER (WHERE g.status IN ('awarded', 'closed')), 0)::float8      AS received,
         coalesce(sum(g.amount_requested) FILTER (WHERE g.status = 'submitted'), 0)::float8                AS pending,
         coalesce(sum(g.amount_requested) FILTER (WHERE g.status = 'declined'), 0)::float8                 AS declined,
         coalesce(sum(g.amount_requested) FILTER (WHERE g.status IN ('prospect', 'drafting')), 0)::float8  AS in_preparation
    FROM grants AS g
    JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id
    LEFT JOIN programs AS pr ON pr.org_id = g.org_id AND pr.program_id = g.program_id
    LEFT JOIN paid ON paid.grant_id = g.grant_id
   WHERE g.org_id = $1 AND g.fiscal_year = $2::int
   GROUP BY 1, 2
   ORDER BY awarded DESC, requested DESC, label`;
}

// ---------------------------------------------------------------- funder history

export type FunderSummaryRow = {
  slug: string;
  name: string;
  kind: string;
  focus: string;
  awards: number;
  first_year: number | null;
  last_year: number | null;
  total_awarded: number;
  has_guidelines: boolean;
};

export const FUNDER_SUMMARY_SQL = `
  SELECT f.slug, f.name, f.kind, f.focus,
         count(g.grant_id) FILTER (WHERE g.status IN ('awarded', 'closed'))::int                AS awards,
         min(g.fiscal_year) FILTER (WHERE g.status IN ('awarded', 'closed'))::int               AS first_year,
         max(g.fiscal_year) FILTER (WHERE g.status IN ('awarded', 'closed'))::int               AS last_year,
         coalesce(sum(g.amount_awarded) FILTER (WHERE g.status IN ('awarded', 'closed')), 0)::float8 AS total_awarded,
         (f.guidelines_md <> '') AS has_guidelines
    FROM funders AS f
    LEFT JOIN grants AS g ON g.org_id = f.org_id AND g.funder_id = f.funder_id
   WHERE f.org_id = $1 AND ($2::int IS NULL OR f.funder_id = $2::int)
   GROUP BY f.funder_id, f.slug, f.name, f.kind, f.focus, f.guidelines_md
   ORDER BY total_awarded DESC, f.name`;

export type FunderGrantRow = {
  fiscal_year: number;
  name: string;
  program: string | null;
  status: string;
  requested: number;
  awarded: number | null;
  received: number;
  decided_on: string | null;
};

export const FUNDER_GRANTS_SQL = `
  SELECT g.fiscal_year::int AS fiscal_year, g.name, pr.name AS program, g.status,
         g.amount_requested::float8 AS requested, g.amount_awarded::float8 AS awarded,
         coalesce((SELECT sum(p.amount) FROM grant_payments AS p WHERE p.org_id = $1 AND p.grant_id = g.grant_id), 0)::float8 AS received,
         g.decided_on::text AS decided_on
    FROM grants AS g
    LEFT JOIN programs AS pr ON pr.org_id = g.org_id AND pr.program_id = g.program_id
   WHERE g.org_id = $1 AND g.funder_id = $2::int
   ORDER BY g.fiscal_year DESC, g.name`;

/** How many fiscal years in a row, ending with the latest award, the funder said yes. */
export function renewalStreak(rows: readonly Pick<FunderGrantRow, "fiscal_year" | "status">[]): number {
  const years = [...new Set(rows.filter((r) => r.status === "awarded" || r.status === "closed").map((r) => r.fiscal_year))].sort((a, b) => b - a);
  let streak = 0;
  for (let i = 0; i < years.length; i += 1) {
    if (i > 0 && years[i] !== years[i - 1]! - 1) break;
    streak += 1;
  }
  return streak;
}

// ---------------------------------------------------------------- guidelines (resources)

export type GuidelinesRow = { slug: string; name: string; kind: string; guidelines_md: string; guidelines_updated_on: string | null };

export const GUIDELINES_LIST_SQL = `
  SELECT f.slug, f.name, f.kind, '' AS guidelines_md, f.guidelines_updated_on::text AS guidelines_updated_on
    FROM funders AS f
   WHERE f.org_id = $1 AND f.guidelines_md <> ''
   ORDER BY f.name`;

export const GUIDELINES_SQL = `
  SELECT f.slug, f.name, f.kind, f.guidelines_md, f.guidelines_updated_on::text AS guidelines_updated_on
    FROM funders AS f
   WHERE f.org_id = $1 AND f.slug = $2::text AND f.guidelines_md <> ''`;
