// The fixed SQL behind the draft-order tools (step 11). The draft itself lives
// in the user's UserState Durable Object; these only read the catalog, for the
// caller's company ($1), to check a product before it goes in the draft and to
// show today's prices when the draft is viewed. submit_draft writes the order
// with create_order's own SQL (src/sales/create-order.ts).

/** Products by exact catalog name, with today's price. $2 = names. */
export const DRAFT_PRODUCTS_SQL = `
  SELECT p.name, p.list_price::float8 AS list_price
    FROM products AS p
   WHERE p.org_id = $1 AND p.name = ANY($2::text[])`;
