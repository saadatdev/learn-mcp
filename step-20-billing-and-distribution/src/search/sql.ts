// The SQL for search by meaning, in one place. No imports, so the tools (in
// the Worker, through forTenant) and the scripts (npm run embed and npm run
// eval:retrieval, as the owner in Node) run exactly the same statements.
//
// The step 5 convention holds: $1 is always the company, which forTenant()
// binds from the verified token, and every table alias says "org_id = $1".
// Row-level security (migration 0008) catches a query that forgets it, and
// test/sales-sql.test.ts catches the forgetting.
//
// Cosine distance is pgvector's <=>: 0 for the same direction, 1 for
// unrelated, 2 for opposite. We report SIMILARITY = 1 - distance, so higher
// is closer, and order by the distance itself so a vector index (HNSW) can be
// used once a company has enough passages for it to matter (NOTES.md).

/** How many passages search_sales_policy returns at most. */
export const TOP_K = 3;

/**
 * The nearest passages to a question, for the company in $1, made by the same
 * model ($3) as the question's vector ($2). Returns up to TOP_K rows; the tool
 * applies the threshold.
 */
export const SEARCH_POLICY_SQL = `
  SELECT p.document_id, d.title, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 AS similarity
    FROM policy_passages AS p
    JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
   WHERE p.org_id = $1 AND d.org_id = $1 AND p.embedding_model = $3
   ORDER BY p.embedding <=> $2::vector
   LIMIT ${TOP_K}`;

/** How many passages the company has from this model ($2): 0 means "no policies loaded", not "not covered". */
export const COUNT_PASSAGES_SQL = `
  SELECT count(*)::int AS n FROM policy_passages AS p WHERE p.org_id = $1 AND p.embedding_model = $2`;

/** Products nearest to a description ($2, from model $3), for the company in $1. $4 is the limit. */
export const FIND_PRODUCTS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
    FROM products AS p
    JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1 AND c.org_id = $1 AND p.description_model = $3
   ORDER BY p.description_embedding <=> $2::vector
   LIMIT $4`;

/** How many of the company's products have a description embedded with model $2. */
export const COUNT_PRODUCT_EMBEDDINGS_SQL = `
  SELECT count(*)::int AS n FROM products AS p WHERE p.org_id = $1 AND p.description_model = $2`;

/** Create the document, or bump its version (replacing title and author). Returns the new version. */
export const UPSERT_DOCUMENT_SQL = `
  INSERT INTO policy_documents AS d (org_id, document_id, title, updated_by)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (org_id, document_id) DO UPDATE
     SET title = excluded.title, version = d.version + 1, updated_at = now(), updated_by = excluded.updated_by
  RETURNING d.version`;

/** Remove the previous version's passages. */
export const DELETE_PASSAGES_SQL = `
  DELETE FROM policy_passages AS p WHERE p.org_id = $1 AND p.document_id = $2`;

/** Insert every passage of the new version in one statement ($4 lines, $5 texts, $6 vectors as text). */
export const INSERT_PASSAGES_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  SELECT $1, $2, x.line, x.content, x.embedding::vector, $3
    FROM unnest($4::int[], $5::text[], $6::text[]) AS x (line, content, embedding)`;

/** Step 16: the current version of one of the company's documents, if it exists (add_policy_document confirms a replace). */
export const DOCUMENT_VERSION_SQL = `
  SELECT title, version FROM policy_documents WHERE org_id = $1 AND document_id = $2`;

/** A query with the company already bound as $1 (forTenant's TenantQuery, or the scripts' equivalent). */
type CompanyQuery = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

export type DocumentToStore = {
  documentId: string;
  title: string;
  passages: Array<{ line: number; content: string }>;
  /** One pgvector text per passage, same order. */
  vectors: string[];
  model: string;
  /** The admin's user ID, or "embed-script". */
  updatedBy: string;
};

/**
 * Replace a document: upsert its row (version + 1), delete its old passages,
 * insert the new ones. Call it inside ONE transaction with the company set,
 * so a reader sees the old version or the new one, never half of each.
 */
export async function replaceDocument(query: CompanyQuery, doc: DocumentToStore): Promise<{ version: number; passages: number }> {
  if (doc.vectors.length !== doc.passages.length) throw new Error("replaceDocument needs one vector per passage.");
  const [row] = await query(UPSERT_DOCUMENT_SQL, [doc.documentId, doc.title, doc.updatedBy]);
  await query(DELETE_PASSAGES_SQL, [doc.documentId]);
  await query(INSERT_PASSAGES_SQL, [
    doc.documentId,
    doc.model,
    doc.passages.map((p) => p.line),
    doc.passages.map((p) => p.content),
    doc.vectors,
  ]);
  return { version: Number(row?.version), passages: doc.passages.length };
}
