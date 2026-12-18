import type { TenantQuery } from "../db/client";

// The one write in Mission Hours v1: a question the data couldn't answer,
// logged for the director to review (note_unanswered), and read back in the
// director's todays_brief. The question is text a person typed, so it is
// returned as data only, and it is never put into SQL except as a parameter.

export const TOPICS = ["programs", "classes", "grants", "funders", "budget", "demographics", "other"] as const;
export type Topic = (typeof TOPICS)[number];

/**
 * Log one question. If the same person logged the same question (ignoring
 * case and spaces) in the last 24 hours and it is still open, nothing new is
 * written: a retried call doesn't fill the director's list with copies.
 *   $2 asked_by (the verified user)  $3 question  $4 reason  $5 topic
 */
export const LOG_QUESTION_SQL = `
  WITH earlier AS (
    SELECT q.question_id
      FROM unanswered_questions AS q
     WHERE q.org_id = $1 AND q.asked_by = $2::text AND q.status = 'open'
       AND q.asked_at > now() - interval '24 hours'
       AND lower(regexp_replace(q.question, '\\s+', ' ', 'g')) = lower(regexp_replace($3::text, '\\s+', ' ', 'g'))
     LIMIT 1
  ), added AS (
    INSERT INTO unanswered_questions (org_id, asked_by, question, reason, topic)
    SELECT $1, $2::text, $3::text, $4::text, $5::text
     WHERE NOT EXISTS (SELECT 1 FROM earlier)
    RETURNING question_id
  )
  SELECT question_id::int AS question_id, true AS is_new FROM added
  UNION ALL
  SELECT question_id::int AS question_id, false AS is_new FROM earlier`;

export async function logQuestion(
  query: TenantQuery,
  entry: { askedBy: string; question: string; reason: string; topic: Topic },
): Promise<{ questionId: number; isNew: boolean }> {
  const row = (await query<{ question_id: number; is_new: boolean }>(LOG_QUESTION_SQL, [entry.askedBy, entry.question, entry.reason, entry.topic]))[0];
  if (!row) throw new Error("Logging the question returned no row.");
  return { questionId: row.question_id, isNew: row.is_new };
}

/** The open questions, newest first (directors see them in todays_brief). */
export const OPEN_QUESTIONS_SQL = `
  SELECT to_char(q.asked_at AT TIME ZONE $2::text, 'YYYY-MM-DD') AS asked_on, q.topic, q.question
    FROM unanswered_questions AS q
   WHERE q.org_id = $1 AND q.status = 'open'
   ORDER BY q.asked_at DESC
   LIMIT $3::int`;

export const OPEN_QUESTION_COUNT_SQL = `
  SELECT count(*)::int AS n FROM unanswered_questions AS q WHERE q.org_id = $1 AND q.status = 'open'`;
