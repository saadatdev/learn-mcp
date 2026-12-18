import type { TenantQuery } from "../db/client";
import { addDays } from "./fiscal";

// The "clean-up" checks in todays_brief: records that look out of date or
// unfinished, so the data the assistant answers from stays trustworthy.
// Each check is fixed SQL over the caller's company and returns at most a
// few rows; the tool turns them into one line each.

/** How old an enrolment count may be, in days, before a running class's count is called stale. */
export const STALE_ENROLMENT_DAYS = 21;
/** How long after an award a first payment is expected. */
export const PAYMENT_EXPECTED_DAYS = 60;
/** How long a submitted application may wait for a decision before it is worth a follow-up. */
export const DECISION_EXPECTED_DAYS = 120;
/** At most this many lines per check. */
const MAX_PER_CHECK = 5;

/** Running classes whose enrolment count is older than $2 (a date), or missing. */
export const STALE_ENROLMENT_SQL = `
  SELECT c.name, e.as_of::text AS as_of
    FROM classes AS c
    JOIN terms AS t ON t.org_id = c.org_id AND t.term_id = c.term_id
    LEFT JOIN class_enrolment AS e ON e.org_id = c.org_id AND e.class_id = c.class_id
   WHERE c.org_id = $1 AND c.status = 'running' AND (e.as_of IS NULL OR e.as_of < $2::date)
   ORDER BY e.as_of NULLS FIRST, c.name
   LIMIT ${MAX_PER_CHECK}`;

/** Awarded grants decided before $2 (a date) with no payment recorded. */
export const AWARD_WITHOUT_PAYMENT_SQL = `
  SELECT g.name, f.name AS funder, g.decided_on::text AS decided_on
    FROM grants AS g
    JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id
   WHERE g.org_id = $1 AND g.status = 'awarded' AND g.decided_on < $2::date
     AND NOT EXISTS (SELECT 1 FROM grant_payments AS p WHERE p.org_id = g.org_id AND p.grant_id = g.grant_id)
   ORDER BY g.decided_on, g.name
   LIMIT ${MAX_PER_CHECK}`;

/** Grants still 'submitted' whose application went in before $2 (a date). */
export const WAITING_FOR_DECISION_SQL = `
  SELECT g.name, f.name AS funder, max(d.submitted_on)::text AS submitted_on
    FROM grants AS g
    JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id
    JOIN grant_deadlines AS d ON d.org_id = g.org_id AND d.grant_id = g.grant_id AND d.kind = 'application'
   WHERE g.org_id = $1 AND g.status = 'submitted' AND d.submitted_on IS NOT NULL
   GROUP BY g.grant_id, g.name, f.name
  HAVING max(d.submitted_on) < $2::date
   ORDER BY 3, 1
   LIMIT ${MAX_PER_CHECK}`;

export type CleanupItem = {
  kind: "stale_enrolment" | "award_without_payment" | "budget_actuals_behind" | "deadline_without_grant_decision";
  text: string;
};

/**
 * Run the checks that any staff member may see. The budget check needs the
 * books-closed month, which only directors see, so the tool adds it itself.
 */
export async function cleanupChecks(query: TenantQuery, today: string): Promise<CleanupItem[]> {
  const items: CleanupItem[] = [];
  const stale = await query<{ name: string; as_of: string | null }>(STALE_ENROLMENT_SQL, [addDays(today, -STALE_ENROLMENT_DAYS)]);
  for (const row of stale) {
    items.push({
      kind: "stale_enrolment",
      text: row.as_of
        ? `Enrolment for "${row.name}" was last updated on ${row.as_of}; refresh it from the student system.`
        : `"${row.name}" is running but has no enrolment count yet.`,
    });
  }
  const unpaid = await query<{ name: string; funder: string; decided_on: string }>(AWARD_WITHOUT_PAYMENT_SQL, [addDays(today, -PAYMENT_EXPECTED_DAYS)]);
  for (const row of unpaid) {
    items.push({ kind: "award_without_payment", text: `"${row.name}" from ${row.funder} was awarded on ${row.decided_on} and no payment is recorded.` });
  }
  const waiting = await query<{ name: string; funder: string; submitted_on: string }>(WAITING_FOR_DECISION_SQL, [addDays(today, -DECISION_EXPECTED_DAYS)]);
  for (const row of waiting) {
    items.push({
      kind: "deadline_without_grant_decision",
      text: `"${row.name}" to ${row.funder} was submitted on ${row.submitted_on} and still has no decision recorded.`,
    });
  }
  return items;
}

/**
 * True when the books are more than one full month behind: on 13 December,
 * November's actuals may still be coming, but October's should be in.
 * `closedThrough` is YYYY-MM or null.
 */
export function actualsBehind(closedThrough: string | null, today: string, fiscalYearFrom: string): boolean {
  const [y, m] = today.split("-").map(Number) as [number, number];
  // The month before last, as YYYY-MM.
  const expected = new Date(Date.UTC(y, m - 1 - 2, 1));
  const expectedMonth = `${expected.getUTCFullYear()}-${String(expected.getUTCMonth() + 1).padStart(2, "0")}`;
  // Early in the year nothing may be due yet.
  if (expectedMonth < fiscalYearFrom.slice(0, 7)) return false;
  return closedThrough === null || closedThrough < expectedMonth;
}
