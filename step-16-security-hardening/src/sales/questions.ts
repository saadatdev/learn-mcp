// The ten business questions the server can answer, each a fixed SQL query
// written and reviewed here. The model picks a question by name; it never
// sends SQL, so it can only run these queries.
//
// The rules every query follows (test/sales-sql.test.ts checks them):
//   * $1 is always the caller's company, bound by readForCompany from the
//     verified token, never from the model's arguments.
//   * Every table a query reads is filtered by its own "<alias>.org_id = $1",
//     even when a join already implies it, so one company can never see
//     another's rows, whatever the joins do.
//   * $2, in ranked questions only, is the number of rows wanted (1 to 50).
//
// Each question is also written for the flat spreadsheet (staging.flat_sales),
// asked the way a spreadsheet user would: compare_designs runs both and shows
// where the flat design gives a different, or no, answer.

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "products_never_sold",
  "orders_per_month",
  "biggest_orders",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

export type Question = {
  title: string;
  /** What the answer means, for the model: one sentence. */
  meaning: string;
  /** Ranked questions take the number of rows wanted as $2. */
  ranked: boolean;
  /** The columns that identify one row of the answer, for comparing designs. Empty: the answer is one row. */
  key: string[];
  /** The query on the normalized tables. */
  sql: string;
  /** The same question asked of the flat spreadsheet, or why it can't be. */
  flat: { sql: string } | { cannotAnswer: string };
};

// The flat table's order lines, with each line's units and total worked out
// the way a spreadsheet does it: a cell holding a list ("1450, 650") is text,
// not a number, so it is left out, just as a spreadsheet's SUM skips text.
const FLAT_LINES = `
  WITH f AS (
    SELECT s.order_no, s.order_date, s.customer_name, s.customer_city, s.product_name, s.category,
           CASE WHEN s.quantity ~ '^[0-9]+$' THEN s.quantity::integer END AS units,
           CASE WHEN s.quantity ~ '^[0-9]+$' AND s.unit_price ~ '^[0-9]+([.][0-9]+)?$'
                THEN s.quantity::numeric * s.unit_price::numeric END AS line_total
      FROM staging.flat_sales AS s
     WHERE s.org_id = $1
  )`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    meaning: "Revenue (quantity times the price on the day of each sale, in rupees) and number of orders for each month, oldest first.",
    ranked: false,
    key: ["month"],
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        FROM orders AS o
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND i.org_id = $1
       GROUP BY month
       ORDER BY month`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT to_char(f.order_date, 'YYYY-MM') AS month,
             count(DISTINCT f.order_no)::int AS orders,
             coalesce(sum(f.line_total), 0)::float8 AS revenue
        FROM f
       GROUP BY month
       ORDER BY month`,
    },
  },

  top_products: {
    title: "Top products by revenue",
    meaning: "The best-selling products by revenue, with their category and units sold, highest first.",
    ranked: true,
    key: ["product"],
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        FROM order_items AS i
        JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE i.org_id = $1 AND p.org_id = $1 AND c.org_id = $1
       GROUP BY p.product_id, p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $2`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.product_name AS product,
             string_agg(DISTINCT f.category, ' / ') AS category,
             coalesce(sum(f.units), 0)::int AS units,
             coalesce(sum(f.line_total), 0)::float8 AS revenue
        FROM f
       GROUP BY f.product_name
       ORDER BY revenue DESC, product
       LIMIT $2`,
    },
  },

  best_customers: {
    title: "Best customers by revenue",
    meaning: "The customers who spent the most, with their city and number of orders, highest first.",
    ranked: true,
    key: ["customer"],
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        FROM customers AS cu
        JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE cu.org_id = $1 AND o.org_id = $1 AND i.org_id = $1
       GROUP BY cu.customer_id, cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $2`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.customer_name AS customer,
             string_agg(DISTINCT f.customer_city, ' / ') AS city,
             count(DISTINCT f.order_no)::int AS orders,
             coalesce(sum(f.line_total), 0)::float8 AS revenue
        FROM f
       GROUP BY f.customer_name
       ORDER BY revenue DESC, customer
       LIMIT $2`,
    },
  },

  revenue_by_category: {
    title: "Revenue by product category",
    meaning: "Revenue and number of products in each category, highest revenue first.",
    ranked: false,
    key: ["category"],
    sql: `
      SELECT c.name AS category,
             count(DISTINCT p.product_id)::int AS products,
             coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue
        FROM categories AS c
        JOIN products AS p ON p.org_id = c.org_id AND p.category_id = c.category_id
        LEFT JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id AND i.org_id = $1
       WHERE c.org_id = $1 AND p.org_id = $1
       GROUP BY c.category_id, c.name
       ORDER BY revenue DESC, category`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.category,
             count(DISTINCT f.product_name)::int AS products,
             coalesce(sum(f.line_total), 0)::float8 AS revenue
        FROM f
       GROUP BY f.category
       ORDER BY revenue DESC, category`,
    },
  },

  revenue_by_city: {
    title: "Revenue by customer city",
    meaning: "Revenue and number of customers for each city, using each customer's current city for all their orders, highest first.",
    ranked: false,
    key: ["city"],
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        FROM customers AS cu
        JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE cu.org_id = $1 AND o.org_id = $1 AND i.org_id = $1
       GROUP BY cu.city
       ORDER BY revenue DESC, city`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.customer_city AS city,
             count(DISTINCT f.customer_name)::int AS customers,
             coalesce(sum(f.line_total), 0)::float8 AS revenue
        FROM f
       GROUP BY f.customer_city
       ORDER BY revenue DESC, city`,
    },
  },

  average_order_value: {
    title: "Average order value",
    meaning: "The number of orders, total revenue, and the average revenue per order, over all the company's sales.",
    ranked: false,
    key: [],
    sql: `
      SELECT count(*)::int AS orders,
             coalesce(sum(t.total), 0)::float8 AS revenue,
             coalesce(round(avg(t.total), 2), 0)::float8 AS average_order_value
        FROM (SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
                FROM orders AS o
                JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
               WHERE o.org_id = $1 AND i.org_id = $1
               GROUP BY o.order_id) AS t`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT count(*)::int AS orders,
             coalesce(sum(t.total), 0)::float8 AS revenue,
             coalesce(round(avg(t.total), 2), 0)::float8 AS average_order_value
        FROM (SELECT f.order_no, coalesce(sum(f.line_total), 0) AS total FROM f GROUP BY f.order_no) AS t`,
    },
  },

  repeat_customers: {
    title: "Repeat customers",
    meaning: "Customers who have ordered more than once, with their number of orders and first and last order dates, most orders first.",
    ranked: false,
    key: ["customer"],
    sql: `
      SELECT cu.name AS customer,
             count(*)::int AS orders,
             min(o.order_date)::text AS first_order,
             max(o.order_date)::text AS last_order
        FROM customers AS cu
        JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
       WHERE cu.org_id = $1 AND o.org_id = $1
       GROUP BY cu.customer_id, cu.name
      HAVING count(*) > 1
       ORDER BY orders DESC, customer`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.customer_name AS customer,
             count(DISTINCT f.order_no)::int AS orders,
             min(f.order_date)::text AS first_order,
             max(f.order_date)::text AS last_order
        FROM f
       GROUP BY f.customer_name
      HAVING count(DISTINCT f.order_no) > 1
       ORDER BY orders DESC, customer`,
    },
  },

  products_never_sold: {
    title: "Products never sold",
    meaning: "Products in the catalog that are on no order yet, with their category and list price. An empty answer means every product has sold.",
    ranked: false,
    key: ["product"],
    sql: `
      SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
        FROM products AS p
        JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1 AND c.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM order_items AS i WHERE i.org_id = $1 AND i.product_id = p.product_id)
       ORDER BY product`,
    flat: {
      cannotAnswer:
        "The flat table can't answer this: it has a row only for a product someone bought, so a product that was " +
        "never sold isn't in it at all. That is the insert anomaly; the normalized design keeps products in their own table.",
    },
  },

  orders_per_month: {
    title: "Orders per month",
    meaning: "The number of orders and of different customers who ordered, for each month, oldest first.",
    ranked: false,
    key: ["month"],
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(*)::int AS orders,
             count(DISTINCT o.customer_id)::int AS customers
        FROM orders AS o
       WHERE o.org_id = $1
       GROUP BY month
       ORDER BY month`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT to_char(f.order_date, 'YYYY-MM') AS month,
             count(DISTINCT f.order_no)::int AS orders,
             count(DISTINCT f.customer_name)::int AS customers
        FROM f
       GROUP BY month
       ORDER BY month`,
    },
  },

  biggest_orders: {
    title: "Biggest orders",
    meaning: "The largest orders by total, with their date, customer and number of lines, largest first.",
    ranked: true,
    key: ["order_no"],
    sql: `
      SELECT o.order_no, o.order_date::text AS order_date, cu.name AS customer,
             count(*)::int AS lines,
             sum(i.quantity * i.unit_price)::float8 AS total
        FROM orders AS o
        JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND cu.org_id = $1 AND i.org_id = $1
       GROUP BY o.order_id, o.order_no, o.order_date, cu.name
       ORDER BY total DESC, o.order_no
       LIMIT $2`,
    flat: {
      sql: `${FLAT_LINES}
      SELECT f.order_no, f.order_date::text AS order_date, f.customer_name AS customer,
             count(*)::int AS lines,
             coalesce(sum(f.line_total), 0)::float8 AS total
        FROM f
       GROUP BY f.order_no, f.order_date, f.customer_name
       ORDER BY total DESC, f.order_no
       LIMIT $2`,
    },
  },
};

/** One row of an answer: column name to value. */
export type Row = Record<string, string | number | null>;

/** Does the company have any orders? Tells "no sales data yet" apart from an empty answer. */
export const HAS_SALES_SQL = `SELECT EXISTS (SELECT 1 FROM orders AS o WHERE o.org_id = $1) AS has_sales`;
