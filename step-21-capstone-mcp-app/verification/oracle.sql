-- Oracle SQL for Harbor Writers (sample), written separately from the server's code.
-- Branch step-21. :org = '591b140753a7496598779b65a9b76a4d'
WITH t AS (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d)
SELECT 'today_ny', (SELECT d FROM t)::text
UNION ALL SELECT 'unique_children_fy27 (org-wide demographic totals, per dimension)', string_agg(DISTINCT s::text, ',') FROM (
  SELECT sum(children) s FROM missionhours.demographic_counts WHERE org_id = :org AND fiscal_year = 2027 AND program_id IS NULL GROUP BY dimension) x
UNION ALL SELECT 'teen_lab_fy27', children_served::text FROM missionhours.program_reach r JOIN missionhours.programs p USING (org_id, program_id)
  WHERE r.org_id = :org AND r.fiscal_year = 2027 AND p.name = 'Teen Publishing Lab'
UNION ALL SELECT 'overdue', count(*)::text FROM missionhours.grant_deadlines WHERE org_id = :org AND submitted_on IS NULL AND due_on < (SELECT d FROM t)
UNION ALL SELECT 'due_next_14', count(*)::text FROM missionhours.grant_deadlines WHERE org_id = :org AND submitted_on IS NULL AND due_on BETWEEN (SELECT d FROM t) AND (SELECT d FROM t) + 14
UNION ALL SELECT 'due_next_90_incl_submitted', count(*)::text FROM missionhours.grant_deadlines WHERE org_id = :org AND due_on BETWEEN (SELECT d FROM t) AND (SELECT d FROM t) + 90
UNION ALL SELECT 'grants_fy27 by status', string_agg(status||' req='||req||' awd='||awd, ' | ') FROM (
  SELECT status, sum(amount_requested) req, coalesce(sum(amount_awarded), 0) awd FROM missionhours.grants WHERE org_id = :org AND fiscal_year = 2027 GROUP BY status) s
UNION ALL SELECT 'received_fy27', sum(p.amount)::text FROM missionhours.grant_payments p JOIN missionhours.grants g USING (org_id, grant_id) WHERE g.org_id = :org AND g.fiscal_year = 2027
UNION ALL (SELECT 'top_funder_fy27', f.name||' = '||sum(g.amount_awarded) FROM missionhours.grants g JOIN missionhours.funders f USING (org_id, funder_id)
  WHERE g.org_id = :org AND g.fiscal_year = 2027 AND g.amount_awarded IS NOT NULL GROUP BY f.name ORDER BY sum(g.amount_awarded) DESC LIMIT 2)
UNION ALL SELECT 'budget_fy27', count(*)||' lines, expense '||sum(budgeted) FILTER (WHERE kind = 'expense') FROM missionhours.budget_lines WHERE org_id = :org AND fiscal_year = 2027
UNION ALL SELECT 'expense_actuals_fy27', sum(a.amount)||' through '||max(a.month) FROM missionhours.budget_actuals a JOIN missionhours.budget_lines l USING (org_id, line_id)
  WHERE l.org_id = :org AND l.fiscal_year = 2027 AND l.kind = 'expense'
UNION ALL SELECT 'lines_no_actuals', string_agg(category, '; ') FROM missionhours.budget_lines l WHERE l.org_id = :org AND l.fiscal_year = 2027
  AND NOT EXISTS (SELECT 1 FROM missionhours.budget_actuals a WHERE a.org_id = l.org_id AND a.line_id = l.line_id)
UNION ALL SELECT 'open_questions', count(*)::text FROM missionhours.unanswered_questions WHERE org_id = :org AND status = 'open'
UNION ALL SELECT 'concourse_owner_is_harbor', (count(*) > 0)::text FROM missionhours.funders WHERE org_id = :org AND name ILIKE 'Concourse%';
-- Deliberate wrong rule, expected to mismatch: adding programs instead of unique children
-- SELECT sum(children_served) FROM missionhours.program_reach WHERE org_id = :org AND fiscal_year = 2027;  -- 169
