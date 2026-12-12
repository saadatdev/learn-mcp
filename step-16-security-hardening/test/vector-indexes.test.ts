import { describe, expect, it } from "vitest";
import { type TestDatabase, ownerClient } from "./owner-db";

// Migration 0009: HNSW indexes for search by meaning, on every tenant database.
// They must use cosine ops, because the tools order by <=> (cosine distance):
// an index built for another operator (<->, <#>) would never be used.
// Why the planner doesn't use them yet at today's size: NOTES.md and
// `npm run db:explain`.

const EXPECTED = [
  { table: "policy_passages", index: "policy_passages_embedding_hnsw", column: "embedding" },
  { table: "products", index: "products_description_embedding_hnsw", column: "description_embedding" },
];

describe.each<TestDatabase>(["shared", "enterprise"])("vector indexes on the %s database", (database) => {
  it.each(EXPECTED)("$index is an HNSW index on $table.$column with vector_cosine_ops", async ({ table, index, column }) => {
    const client = await ownerClient(database);
    try {
      const { rows } = await client.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 AND indexname = $2",
        [table, index],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.indexdef).toMatch(new RegExp(`USING hnsw \\(${column} vector_cosine_ops\\)`));
    } finally {
      await client.end();
    }
  });
});
