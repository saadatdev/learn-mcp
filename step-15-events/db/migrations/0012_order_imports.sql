-- Step 12: background order imports through Cloudflare Queues.
--
-- bulk_import_orders records one row in `imports`, then sends the CSV rows to
-- the learn-mcp-step-12-order-imports queue in batches of 50. The queue
-- consumer writes each batch in ONE transaction and records every row's
-- outcome in `import_rows`. get_import_status reads both.
--
-- Queues deliver a message AT LEAST once, so the consumer must be safe to run
-- twice. Two keys make it so:
--   * import_rows (org_id, import_id, row_no): a row already recorded is
--     skipped when its message comes again;
--   * orders (org_id, import_id, import_row), unique: even two copies of one
--     message running at the same moment can't both create the row's order.

CREATE TABLE public.imports (
  org_id        text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id     uuid        NOT NULL,
  -- The Better Auth user ID of the admin who started it (an ID, not a name or email).
  -- The consumer re-checks THIS user's membership and role before each batch.
  started_by    text        NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- An optional label from the caller, such as the file's name.
  label         text        CHECK (label IS NULL OR length(label) <= 100),
  --   queued    recorded, nothing processed yet
  --   running   at least one batch processed
  --   finished  every row is imported or failed
  --   refused   stopped: the user who started it lost the right to import (reason says why)
  --   failed    stopped: the batches couldn't be queued (reason says why)
  status        text        NOT NULL DEFAULT 'queued'
                            CHECK (status IN ('queued', 'running', 'finished', 'refused', 'failed')),
  total_rows    integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_batches integer     NOT NULL CHECK (total_batches BETWEEN 1 AND 20),
  reason        text        CHECK (reason IS NULL OR length(reason) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (org_id, import_id)
);

COMMENT ON TABLE public.imports IS
  'Step 12: one row per bulk order import. Processed in the background by the order-imports queue consumer.';

-- get_import_status lists a user's own imports, newest first.
CREATE INDEX imports_org_user_created ON public.imports (org_id, started_by, created_at DESC);

CREATE TABLE public.import_rows (
  org_id     text        NOT NULL,
  import_id  uuid        NOT NULL,
  -- The row's line in the CSV (the header is line 1), as a spreadsheet numbers it.
  row_no     integer     NOT NULL CHECK (row_no BETWEEN 2 AND 1000000),
  outcome    text        NOT NULL CHECK (outcome IN ('imported', 'failed')),
  -- The order created from the row (imported rows only).
  order_no   text,
  -- Why the row failed, in words a person can act on (failed rows only).
  reason     text        CHECK (reason IS NULL OR length(reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  CHECK ((outcome = 'imported' AND order_no IS NOT NULL AND reason IS NULL)
      OR (outcome = 'failed' AND order_no IS NULL AND reason IS NOT NULL))
);

COMMENT ON TABLE public.import_rows IS
  'Step 12: the outcome of each processed CSV row. Its key makes a redelivered queue message skip rows already done.';

-- Which import and row an order came from (NULL for every other order).
ALTER TABLE public.orders ADD COLUMN import_id uuid;
ALTER TABLE public.orders ADD COLUMN import_row integer;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_import_fkey FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id);
ALTER TABLE public.orders
  ADD CONSTRAINT orders_import_row_together CHECK ((import_id IS NULL) = (import_row IS NULL));
CREATE UNIQUE INDEX orders_org_import_row_key ON public.orders (org_id, import_id, import_row)
  WHERE import_id IS NOT NULL;

-- Row-level security, forced, the same policy as every business table.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector: read and add both; change only an import's progress, never
-- who started it, its company or its size. No DELETE, no TRUNCATE.
GRANT SELECT, INSERT ON public.imports TO mcp_connector;
GRANT UPDATE (status, reason, updated_at, finished_at) ON public.imports TO mcp_connector;
GRANT SELECT, INSERT ON public.import_rows TO mcp_connector;
REVOKE TRUNCATE ON public.imports, public.import_rows FROM neondb_owner, mcp_connector;
