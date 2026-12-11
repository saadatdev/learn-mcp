-- Orders remember which draft they came from (step 11, prompt 4).
--
-- A user builds a draft order in their UserState Durable Object, then
-- submit_draft writes it to Neon with the same transaction as create_order.
-- If the connection drops after the order is saved but before the draft is
-- cleared, the user (or the model) will submit again. The draft keeps the same
-- draft_id until it is cleared, so the second submit finds the order already
-- saved for that draft and returns it instead of creating a second one.
--
-- * draft_id is NULL for orders made any other way (create_order, the form,
--   the seed), so existing rows and tools are unchanged.
-- * Unique per company, with org_id first like every other key: two companies
--   can never collide, and the index can't be used to probe another company's
--   drafts (row-level security still applies to every read).
-- * The connector already has INSERT and SELECT on orders (migration 0005),
--   which covers the new column; no grant changes.

ALTER TABLE public.orders ADD COLUMN draft_id uuid;

CREATE UNIQUE INDEX orders_org_draft_id_key
    ON public.orders (org_id, draft_id)
 WHERE draft_id IS NOT NULL;
