-- Step 15: the events outbox (the transactional outbox pattern).
--
-- create_order (and submit_draft, which shares its code) writes each event
-- into this table IN THE SAME TRANSACTION as the order that caused it:
--
--   * a rolled-back order leaves no event behind, because the event row is
--     rolled back with it;
--   * a committed order always has its event, even if publishing it fails
--     afterwards: the company's EventHub Durable Object reads this table
--     again on its next alarm and publishes whatever it hasn't yet.
--
-- The table is also the event history: events/poll and list_recent_events
-- read it directly, and a poll cursor is a position (seq) in it.
--
-- Ordering. Every insert first takes the company's transaction-level advisory
-- lock 'events:<org_id>' (src/events/outbox.ts), BEFORE the identity value is
-- drawn and until COMMIT. So within one company, seq values become visible in
-- the order they were drawn, and a reader that has seen seq N has seen every
-- earlier event of that company. That is what makes "seq > cursor" a safe poll.

CREATE TABLE public.events (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The position in the stream. Shared by all companies in this database, so a
  -- company sees gaps in it; a cursor only ever means "after this position".
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  -- The stable ID a client deduplicates on (the extension's eventId).
  event_id    uuid        NOT NULL,
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  -- The payload: IDs and a few figures, never a customer's email, phone or
  -- address. Small by design (the extension asks for minimal payloads).
  data        jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2000),
  -- For events that must happen at most once per company, such as one
  -- sales.threshold_reached per month and target. NULL for the others (NULLs
  -- never collide in a UNIQUE constraint).
  dedupe_key  text        CHECK (dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 200),
  -- The tenant envelope of the request that caused it (step 7): who, and which request.
  user_id     text        CHECK (user_id IS NULL OR user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  request_id  text        CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

COMMENT ON TABLE public.events IS
  'Step 15: the events outbox, written in the same transaction as the change that caused each event, read by events/poll, list_recent_events and the EventHub relay.';

-- events/poll reads one event type after a cursor; list_recent_events reads the newest.
CREATE INDEX events_org_name_seq ON public.events (org_id, name, seq);

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.events
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append-only for the Worker: it may add events and read them, never change or
-- delete one, so a published event can't be rewritten after the fact.
GRANT SELECT, INSERT ON public.events TO mcp_connector;
REVOKE TRUNCATE ON public.events FROM neondb_owner, mcp_connector;
