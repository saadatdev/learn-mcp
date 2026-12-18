import type { TenantQuery } from "../db/client";
import { containsPattern } from "./text";

// Programs, terms and classes: the SQL behind program_numbers, class_status,
// term_numbers and the class part of todays_brief.
//
// Every statement:
//  - is fixed text with parameters; nothing the model writes becomes SQL;
//  - names the company as $1 (forTenant binds it from the verified token) on
//    every table it reads, AND runs under row-level security, so a query that
//    forgot the filter would still see only this company;
//  - casts dates to text and counts to int, so pg returns plain values.

// ---------------------------------------------------------------- programs

export type ProgramRef = { programId: number; slug: string; name: string };

export const PROGRAMS_SQL = `
  SELECT p.program_id::int AS "programId", p.slug, p.name
    FROM programs AS p
   WHERE p.org_id = $1
   ORDER BY p.name`;

/**
 * Find one program from what the user typed: its slug, or a part of its name.
 * Returns the match, or every candidate when it is ambiguous or unknown, so
 * the tool can list the real names instead of guessing.
 */
export async function findProgram(query: TenantQuery, text: string): Promise<{ match: ProgramRef | null; candidates: ProgramRef[] }> {
  const all = await query<ProgramRef>(PROGRAMS_SQL);
  const wanted = text.trim().toLowerCase();
  const exact = all.find((p) => p.slug === wanted || p.name.toLowerCase() === wanted);
  if (exact) return { match: exact, candidates: [exact] };
  const partial = all.filter((p) => p.name.toLowerCase().includes(wanted) || p.slug.includes(wanted));
  return partial.length === 1 ? { match: partial[0]!, candidates: partial } : { match: null, candidates: partial.length ? partial : all };
}

export type ProgramNumbersRow = {
  slug: string;
  name: string;
  kind: string;
  classes: number;
  cancelled: number;
  sessions_held: number;
  sessions_planned: number;
  seats: number;
  children_served: number | null;
  participants: number | null;
  reach_as_of: string | null;
};

/**
 * Per program, for one fiscal year: classes in the year's terms (a term
 * belongs to the fiscal year its first day falls in), sessions and seats, and
 * the student system's reach numbers (program_reach).
 *   $2, $3  the fiscal year's first and last day
 *   $4      the fiscal year
 *   $5      one program_id, or NULL for all
 */
export const PROGRAM_NUMBERS_SQL = `
  WITH year_classes AS (
    SELECT c.program_id, c.status, c.sessions_held, c.sessions_planned, c.capacity
      FROM classes AS c
      JOIN terms AS t ON t.org_id = c.org_id AND t.term_id = c.term_id
     WHERE c.org_id = $1 AND t.starts_on BETWEEN $2::date AND $3::date
  )
  SELECT p.slug, p.name, p.kind,
         count(yc.program_id) FILTER (WHERE yc.status <> 'cancelled')::int                  AS classes,
         count(yc.program_id) FILTER (WHERE yc.status = 'cancelled')::int                   AS cancelled,
         coalesce(sum(yc.sessions_held) FILTER (WHERE yc.status <> 'cancelled'), 0)::int    AS sessions_held,
         coalesce(sum(yc.sessions_planned) FILTER (WHERE yc.status <> 'cancelled'), 0)::int AS sessions_planned,
         coalesce(sum(yc.capacity) FILTER (WHERE yc.status <> 'cancelled'), 0)::int         AS seats,
         r.children_served::int AS children_served,
         r.participants::int    AS participants,
         r.as_of::text          AS reach_as_of
    FROM programs AS p
    LEFT JOIN year_classes AS yc ON yc.program_id = p.program_id
    LEFT JOIN program_reach AS r ON r.org_id = p.org_id AND r.program_id = p.program_id AND r.fiscal_year = $4
   WHERE p.org_id = $1 AND ($5::int IS NULL OR p.program_id = $5::int)
   GROUP BY p.program_id, p.slug, p.name, p.kind, r.children_served, r.participants, r.as_of
  HAVING count(yc.program_id) > 0 OR r.children_served IS NOT NULL OR bool_or(p.active)
   ORDER BY p.name`;

// ---------------------------------------------------------------- terms

export type TermRow = { termId: number; name: string; season: string; from: string; to: string };

export const TERMS_SQL = `
  SELECT t.term_id::int AS "termId", t.name, t.season, t.starts_on::text AS "from", t.ends_on::text AS "to"
    FROM terms AS t
   WHERE t.org_id = $1
   ORDER BY t.starts_on`;

/**
 * The term a question is about: the one named (exactly, or the only partial
 * match), or by default the term running today, else the next one to start,
 * else the most recent one. Returns null with the real names when it can't tell.
 */
export function pickTerm(terms: readonly TermRow[], today: string, name?: string): { term: TermRow | null; names: string[] } {
  const names = terms.map((t) => t.name);
  if (name) {
    const wanted = name.trim().toLowerCase();
    const exact = terms.find((t) => t.name.toLowerCase() === wanted);
    if (exact) return { term: exact, names };
    const partial = terms.filter((t) => t.name.toLowerCase().includes(wanted));
    return { term: partial.length === 1 ? partial[0]! : null, names };
  }
  const running = terms.find((t) => t.from <= today && today <= t.to);
  const next = terms.find((t) => t.from > today);
  const last = [...terms].reverse().find((t) => t.to < today);
  return { term: running ?? next ?? last ?? null, names };
}

/** The same season a year earlier ("Fall 2025" for "Fall 2026"), by dates rather than by name. */
export function sameTermLastYear(terms: readonly TermRow[], term: TermRow): TermRow | null {
  const lastYear = `${Number(term.from.slice(0, 4)) - 1}${term.from.slice(4)}`;
  const candidates = terms.filter((t) => t.season === term.season && t.from.slice(0, 4) === lastYear.slice(0, 4));
  return candidates[0] ?? null;
}

// ---------------------------------------------------------------- classes

export const CLASS_STATUSES = ["planned", "running", "completed", "cancelled"] as const;

export type ClassRow = {
  name: string;
  program: string;
  program_slug: string;
  site: string;
  area: string;
  grade_band: string;
  weekday: string;
  status: (typeof CLASS_STATUSES)[number];
  capacity: number;
  sessions_planned: number;
  sessions_held: number;
  enrolled: number | null;
  waitlisted: number | null;
  as_of: string | null;
};

/**
 * The classes of one term, with their enrolment counts.
 *   $2  term_id
 *   $3  program_id or NULL
 *   $4  a pattern for the site's name or area (containsPattern), or NULL
 *   $5  a status, or NULL
 */
export const CLASSES_SQL = `
  SELECT c.name, p.name AS program, p.slug AS program_slug, s.name AS site, s.area,
         c.grade_band, c.weekday, c.status, c.capacity::int AS capacity,
         c.sessions_planned::int AS sessions_planned, c.sessions_held::int AS sessions_held,
         e.enrolled::int AS enrolled, e.waitlisted::int AS waitlisted, e.as_of::text AS as_of
    FROM classes AS c
    JOIN programs AS p ON p.org_id = c.org_id AND p.program_id = c.program_id
    JOIN sites    AS s ON s.org_id = c.org_id AND s.site_id = c.site_id
    LEFT JOIN class_enrolment AS e ON e.org_id = c.org_id AND e.class_id = c.class_id
   WHERE c.org_id = $1 AND c.term_id = $2::int
     AND ($3::int IS NULL OR c.program_id = $3::int)
     AND ($4::text IS NULL OR s.name ILIKE $4::text OR s.area ILIKE $4::text)
     AND ($5::text IS NULL OR c.status = $5::text)
   ORDER BY p.name, c.name`;

export async function classesOfTerm(
  query: TenantQuery,
  termId: number,
  filters: { programId?: number | null; site?: string | null; status?: string | null } = {},
): Promise<ClassRow[]> {
  return query<ClassRow>(CLASSES_SQL, [termId, filters.programId ?? null, filters.site ? containsPattern(filters.site) : null, filters.status ?? null]);
}

/** Why a class deserves a look, or null. Worked out from the real counts, before suppression. */
export type ClassFlag = "waitlist" | "full" | "under_enrolled" | "cancelled";

export function classFlag(row: Pick<ClassRow, "status" | "capacity" | "enrolled" | "waitlisted">): ClassFlag | null {
  if (row.status === "cancelled") return "cancelled";
  if (row.status === "completed" || row.enrolled === null) return null;
  if ((row.waitlisted ?? 0) > 0) return "waitlist";
  if (row.enrolled >= row.capacity) return "full";
  // Under half full is worth a look: a class that may not run, or needs outreach.
  if (row.enrolled * 2 < row.capacity) return "under_enrolled";
  return null;
}
