-- Search by meaning (step 8, prompt 3).
--
-- pgvector stores an embedding (1,024 numbers from bge-m3) beside the text it
-- was made from, and compares two with cosine distance (<=>). Everything here
-- is business data, so it follows the rules every business table follows
-- (migrations 0005 to 0007):
--  * org_id is in every row and every key, so a company's passages can't
--    collide with or point at another's;
--  * row-level security is enabled AND forced, with the one tenant_isolation
--    policy on app.tenant_id (USING and WITH CHECK);
--  * the connector gets only the rights the tools need, and nobody gets TRUNCATE.
--
-- The company and its vectors live in the SAME row. Book lesson 19.13: with
-- the vectors in a table of their own, an approximate index's candidates come
-- from every company and the filter afterwards throws most of them away.
--
-- Every vector records the model that made it (embedding_model). Vectors from
-- two models can't be compared, so a search only reads rows from the model it
-- embedded the question with: the deterministic test embedder's vectors and
-- bge-m3's never meet.
--
-- Runs on every tenant database (npm run db:migrate:all), so an enterprise
-- company's policies live in its own database like the rest of its data.

CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0006 revoked EXECUTE on new functions from PUBLIC, so the
-- connector can't even use pgvector's <=> operator yet. Grant EXECUTE on
-- pgvector's OWN functions only (members of the extension), nothing else.
-- None of them is SECURITY DEFINER (test/rls.test.ts checks every function).
DO $$
DECLARE
  routine regprocedure;
BEGIN
  FOR routine IN
    SELECT p.oid::regprocedure
      FROM pg_proc AS p
      JOIN pg_depend AS d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      JOIN pg_extension AS e ON e.oid = d.refobjid
     WHERE e.extname = 'vector'
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO mcp_connector', routine);
  END LOOP;
END
$$;

-- A company's policy documents: one row per document, the passages below.
CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- A short name for the document, such as "discounts": what answers cite.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  title       text        NOT NULL CHECK (title <> '' AND title = btrim(title) AND length(title) <= 100),
  -- Goes up by one each time add_policy_document (or npm run embed) replaces it.
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who loaded it, or "embed-script".
  updated_by  text        NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  PRIMARY KEY (org_id, document_id)
);

-- One passage per numbered rule, with the line it starts on, so an answer can
-- cite "Discount policy, line 5".
CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line BETWEEN 1 AND 10000),
  content         text         NOT NULL CHECK (content <> '' AND length(content) <= 2000),
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (embedding_model ~ '^[@A-Za-z0-9/._-]{1,100}$'),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the foreign key too: a passage can only belong to
  -- its own company's document. Replacing a document deletes its passages.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.policy_documents IS 'A company''s sales policies (discounts, returns, credit terms). Passages are in policy_passages.';
COMMENT ON TABLE public.policy_passages  IS 'One numbered rule of a policy document, with its line and its bge-m3 embedding.';
COMMENT ON COLUMN public.policy_passages.embedding_model IS 'The model that made the embedding. Search compares only vectors from the same model.';

-- Products get a plain description to search by meaning ("something to stop
-- a leaking joint"), and its embedding. npm run embed fills the embeddings.
ALTER TABLE public.products
  ADD COLUMN description           text         CHECK (description <> '' AND length(description) <= 300),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text         CHECK (description_model ~ '^[@A-Za-z0-9/._-]{1,100}$'),
  -- A vector without its model (or a model without a vector) can't be searched safely.
  ADD CONSTRAINT products_embedding_has_model CHECK ((description_embedding IS NULL) = (description_model IS NULL));

COMMENT ON COLUMN public.products.description IS 'One plain sentence saying what the product is for. Searched by meaning by find_products.';

-- One sentence per sample product, by name. The migration runs as the owner,
-- so this fills in every company that has these sample products (the demo
-- company and every company seeded from it); seed-my-company copies the
-- description for companies seeded later.
UPDATE public.products AS p
   SET description = d.description
  FROM (VALUES
    ('Ball valve 1in',                    'A brass quarter-turn valve for one-inch water pipes that shuts off the flow to a tap, a tank or a whole line.'),
    ('Claw hammer 16oz',                  'A 16-ounce steel hammer for driving nails into wood, with a curved claw for pulling them back out.'),
    ('Copper wire 2.5mm (90m coil)',      'A 90-metre coil of 2.5 mm copper cable for wiring household power sockets and lighting circuits.'),
    ('Emulsion paint white 4L',           'Four litres of water-based white emulsion paint for interior walls and ceilings.'),
    ('Hex nut M8 (box of 100)',           'A box of 100 zinc-plated M8 hexagon nuts that tighten onto M8 bolts and threaded rod.'),
    ('LED bulb 12W',                      'An energy-saving 12-watt LED light bulb that gives bright white light for homes and shops.'),
    ('Measuring tape 5m',                 'A five-metre retractable steel tape for measuring rooms, timber and pipe runs.'),
    ('PPR pipe 25mm (4m)',                'A four-metre length of 25 mm PPR plastic pipe for hot and cold water supply lines.'),
    ('PTFE thread seal tape',             'Thin white tape wrapped around pipe threads to seal joints and stop small water leaks.'),
    ('PVC electrical tape 19mm',          'A roll of 19 mm insulating tape for wrapping and covering electrical wire joints.'),
    ('Paint roller 9in',                  'A nine-inch roller for spreading paint quickly and evenly over large walls.'),
    ('Pipe wrench 18in',                  'An 18-inch heavy-duty adjustable wrench for gripping and turning steel pipes and fittings.'),
    ('Screwdriver set 6-piece',           'Six flat and cross-head screwdrivers in common sizes for assembling and repairing fittings.'),
    ('Steel hex bolt M8x50 (box of 100)', 'A box of 100 M8 steel bolts, 50 mm long, for fixing brackets, frames and machinery.'),
    ('Switch socket 13A',                 'A wall-mounted 13-amp switched power socket for plugging in household appliances.'),
    ('Wall plugs 8mm (pack of 100)',      'A pack of 100 plastic anchors that hold screws firmly in brick and concrete walls.'),
    ('Wood screws 4x40 (box of 200)',     'A box of 200 screws, 4 by 40 mm, for joining timber and fixing wood to walls.')
  ) AS d (name, description)
 WHERE p.name = d.name;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege for the connector:
--  * search_sales_policy reads both tables;
--  * add_policy_document replaces a document in one transaction: upsert the
--    document row (INSERT ... ON CONFLICT DO UPDATE), delete its passages,
--    insert the new ones. Documents are never deleted by a tool.
--  * products stays SELECT-only (migration 0005): embeddings are written by
--    npm run embed as the owner, never by a tool.
-- No TRUNCATE for anyone: it ignores row-level security.
GRANT SELECT, INSERT, UPDATE ON public.policy_documents TO mcp_connector;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO mcp_connector;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM neondb_owner, mcp_connector;
