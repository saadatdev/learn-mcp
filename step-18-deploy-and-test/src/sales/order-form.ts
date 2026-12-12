// The fixed SQL behind open_order_form: the caller's customers and products,
// for the OrderForm widget's pick lists.
//
// Parameters: $1 the caller's company (added by forTenant), $2 the row limit.
// Every table is filtered by its own "<alias>.org_id = $1" (test/sales-sql.test.ts
// checks), on top of row-level security, which already hides other companies.

export const FORM_CUSTOMERS_SQL = `
  SELECT c.email, c.name, c.city
    FROM customers AS c
   WHERE c.org_id = $1
   ORDER BY c.name, c.email
   LIMIT $2`;

export const FORM_PRODUCTS_SQL = `
  SELECT p.name, g.name AS category, p.list_price::float8 AS list_price
    FROM products AS p
    JOIN categories AS g ON g.org_id = $1 AND g.category_id = p.category_id
   WHERE p.org_id = $1
   ORDER BY p.name
   LIMIT $2`;
