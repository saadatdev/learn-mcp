-- Step 20: plans, each company's plan, Stripe Checkout sessions and the
-- Stripe events already applied (BILLING.md has the design).
--
-- Like every migration, this runs on EVERY tenant database (npm run
-- db:migrate:all): an enterprise company's plan lives in its own database,
-- beside the rest of its data, and no tool knows which database it is using.
--
--   billing_plans              the three plans and their monthly limits. The
--                              same for every company (like the catalog of a
--                              shop), so it has no org_id and no row-level
--                              security: the connector may only read it.
--   company_plans              one row per company that has ever had a plan
--                              change. No row means the default plan (free).
--   billing_checkout_sessions  every Stripe Checkout session the server created,
--                              recorded against the company that asked for it
--                              BEFORE the user is sent to Stripe. The webhook
--                              finds the company here, never from Stripe's
--                              metadata or anything a client sent.
--   billing_events             the Stripe event IDs already handled, so a
--                              repeated delivery changes nothing.
--
-- The connector may never DELETE or TRUNCATE any of them.

-- ---------------------------------------------------------------- the plans

CREATE TABLE public.billing_plans (
  plan_id              text     PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name                 text     NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  sort_order           smallint NOT NULL UNIQUE,
  -- What the plan costs a month, in US cents (the Stripe price must match: BILLING.md).
  monthly_price_cents  integer  NOT NULL CHECK (monthly_price_cents >= 0),
  -- Every tool call counts as one, reads included (the server pays for each).
  monthly_tool_calls   integer  NOT NULL CHECK (monthly_tool_calls > 0),
  -- Sales reports are counted in months covered: a year-long report uses 12.
  monthly_report_months integer NOT NULL CHECK (monthly_report_months > 0),
  -- The longest single report the plan allows, in months.
  max_report_months    smallint NOT NULL CHECK (max_report_months BETWEEN 1 AND 36),
  -- Background bulk imports (step 12): Neon writes the company doesn't see.
  bulk_imports         boolean  NOT NULL
);

COMMENT ON TABLE public.billing_plans IS
  'Step 20: the three plans and their monthly limits. The same for every company; read-only for the connector.';

INSERT INTO public.billing_plans
  (plan_id, name, sort_order, monthly_price_cents, monthly_tool_calls, monthly_report_months, max_report_months, bulk_imports)
VALUES
  ('free', 'Free',   1,     0,   1000,  24, 12, false),
  ('pro',  'Pro',    2,  4900,  20000,  96, 24, true),
  ('team', 'Team',   3, 14900, 100000, 360, 36, true)
ON CONFLICT (plan_id) DO NOTHING;

GRANT SELECT ON public.billing_plans TO mcp_connector;
REVOKE TRUNCATE ON public.billing_plans FROM neondb_owner, mcp_connector;

-- ---------------------------------------------------------------- each company's plan

CREATE TABLE public.company_plans (
  org_id                 text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  plan_id                text        NOT NULL REFERENCES public.billing_plans (plan_id),
  -- Stripe's subscription status, simplified: active (or trialing), past_due, canceled.
  status                 text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text        CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text        CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  current_period_end     timestamptz,
  -- When Stripe created the event behind the last change applied here. An event
  -- created before it is older news, and is ignored (it arrived late).
  stripe_event_at        timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- A Better Auth user ID, or the webhook's service identity.
  updated_by             text        NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 64)
);

COMMENT ON TABLE public.company_plans IS
  'Step 20: the company''s plan, changed only by the Stripe webhook. No row means the default (free) plan.';

ALTER TABLE public.company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_plans
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_plans TO mcp_connector;
REVOKE TRUNCATE ON public.company_plans FROM neondb_owner, mcp_connector;

-- ---------------------------------------------------------------- Checkout sessions

CREATE TABLE public.billing_checkout_sessions (
  org_id                 text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  session_id             text        NOT NULL CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,250}$'),
  -- The plan this session buys, decided by the server when it created the session.
  plan_id                text        NOT NULL REFERENCES public.billing_plans (plan_id) CHECK (plan_id <> 'free'),
  -- The owner or admin who asked for it (a Better Auth user ID).
  created_by             text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  status                 text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  -- Filled from the completed session, so later subscription events find the company too.
  stripe_subscription_id text        CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  created_at             timestamptz NOT NULL DEFAULT now(),
  completed_at           timestamptz,
  PRIMARY KEY (org_id, session_id)
);

COMMENT ON TABLE public.billing_checkout_sessions IS
  'Step 20: Stripe Checkout sessions, recorded against the company before checkout. The webhook finds the company here.';

CREATE INDEX billing_checkout_sessions_session ON public.billing_checkout_sessions (session_id);
CREATE INDEX billing_checkout_sessions_subscription ON public.billing_checkout_sessions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_checkout_sessions
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The ONE narrow lookup the webhook needs. A Stripe webhook arrives with no
-- signed-in user, so the company isn't known yet and the tenant policy above
-- hides every row. With app.billing_lookup set to ONE Stripe ID (a Checkout
-- session or a subscription), and app.tenant_id NOT set, this policy shows the
-- row (or rows) recording that ID, and nothing else; SELECT only, so it can't
-- change anything. src/db/client.ts (lookupBillingCompany) is the only code that
-- sets app.billing_lookup, in a READ ONLY transaction that reads org_id and
-- nothing more. With neither setting, no row is visible at all.
CREATE POLICY stripe_lookup ON public.billing_checkout_sessions
  FOR SELECT
  USING (
    current_setting('app.billing_lookup', true) IS NOT NULL
    AND current_setting('app.billing_lookup', true) <> ''
    AND (session_id = current_setting('app.billing_lookup', true)
         OR stripe_subscription_id = current_setting('app.billing_lookup', true))
  );

GRANT SELECT, INSERT ON public.billing_checkout_sessions TO mcp_connector;
-- Only what the webhook moves on: the status, the subscription and when it completed.
GRANT UPDATE (status, stripe_subscription_id, completed_at) ON public.billing_checkout_sessions TO mcp_connector;
REVOKE TRUNCATE ON public.billing_checkout_sessions FROM neondb_owner, mcp_connector;

-- ---------------------------------------------------------------- Stripe events already applied

CREATE TABLE public.billing_events (
  org_id        text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_id      text        NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  type          text        NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  -- When Stripe created the event (its `created`), not when it arrived.
  event_created timestamptz NOT NULL,
  -- What the handler did with it: applied, stale (older than the last change) or ignored.
  outcome       text        NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

COMMENT ON TABLE public.billing_events IS
  'Step 20: every Stripe event handled for the company, so a repeated delivery is recognised and changes nothing.';

ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_events
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append-only, like the events outbox.
GRANT SELECT, INSERT ON public.billing_events TO mcp_connector;
REVOKE TRUNCATE ON public.billing_events FROM neondb_owner, mcp_connector;
