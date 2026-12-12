-- Step 8, prompt 8: approximate-nearest-neighbour (HNSW) indexes for search by meaning.
--
-- What EXPLAIN showed (npm run db:explain, NOTES.md): at today's size (15 rules
-- and 17 products a company) and even at 5,000 passages across 20 companies,
-- Postgres does NOT use these indexes. Every search filters by org_id, which
-- leads each primary key, so the planner reads just that company's rows and
-- sorts them by exact distance. That is cheap and exactly right while a
-- company has hundreds of passages.
--
-- These indexes start to matter when ONE company has many thousands of rows
-- and sorting them all on every question gets slow. Then:
--  - an HNSW scan returns hnsw.ef_search (default 40) nearest candidates from
--    the WHOLE table, and only then drops other companies' rows, so a small
--    company can get fewer than 3 passages back ("post-filtering");
--  - pgvector 0.8's iterative scan (SET LOCAL hnsw.iterative_scan = strict_order,
--    inside forTenant) keeps scanning until enough of the company's rows are
--    found; a partial index per large company is the other fix.
-- Results from an approximate index can differ slightly from an exact sort, so
-- re-run npm run eval:retrieval after the planner starts using one.
--
-- vector_cosine_ops because the tools order by <=> (cosine distance). Built
-- without CONCURRENTLY: the migration runs in a transaction, and these tables
-- are small. On a large live table, build it CONCURRENTLY outside a transaction.

CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- description_embedding is NULL until a product is embedded; NULLs aren't indexed.
CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
