-- Step 14: sales reports as MCP tasks (the Tasks extension).
--
-- generate_sales_report records a report run here exactly as step 13's
-- start_sales_report does, and the same Workflow builds it. Three things are
-- new, and step 13's rows keep working unchanged (the new columns are NULL or
-- false for them):
--
--   * A report can cover any run of whole months, up to 36 (period_start to
--     period_end), not only one calendar year. A step 13 row has no period and
--     covers its `year`. `year` stays the year the period starts in, so the
--     year check and every step 13 query still hold.
--   * `task` says the run was started as an MCP task: tasks/get, tasks/update
--     and tasks/cancel only ever find rows with task = true, so a reportId from
--     start_sales_report is not a task ID.
--   * A new stage, 'confirming': a report of more than twelve months waits
--     here, as an MCP task in input_required, until the person who asked for
--     it confirms (an elicitation form answered with tasks/update).

ALTER TABLE public.reports
  -- The first day of the first month, and the first day AFTER the last month
  -- (an exclusive end, like the orders query's `< $3`). Both or neither.
  ADD COLUMN period_start date,
  ADD COLUMN period_end   date,
  ADD COLUMN task         boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT reports_period_check CHECK (
    (period_start IS NULL AND period_end IS NULL)
    OR (
      period_start IS NOT NULL AND period_end IS NOT NULL
      AND extract(day FROM period_start) = 1
      AND extract(day FROM period_end) = 1
      AND period_end > period_start
      AND period_end <= period_start + interval '36 months'
      AND extract(year FROM period_start) = year
    )
  );

-- The stage list gains 'confirming' (waiting for the requester's confirmation).
ALTER TABLE public.reports DROP CONSTRAINT reports_stage_check;
ALTER TABLE public.reports ADD CONSTRAINT reports_stage_check
  CHECK (stage IN ('starting', 'confirming', 'reading', 'awaiting_approval', 'published',
                   'refused', 'expired', 'cancelled', 'failed'));

COMMENT ON COLUMN public.reports.task IS
  'Step 14: true if the run was started as an MCP task (generate_sales_report); only these rows answer tasks/get, tasks/update and tasks/cancel.';

-- No new grants: INSERT on reports is already table-wide, so the connector can
-- set the period and the task flag when it records a run; it can't UPDATE them
-- afterwards (the column grants from 0013 list neither), so a run's period and
-- whether it is a task never change once recorded.
