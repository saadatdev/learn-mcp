-- Oracle SQL for company A, written separately from the server's code.
-- Run on the Neon branch named in oracle.md. Replace :org with company A's org id.
WITH lines AS (
  SELECT o.order_id, o.order_no, o.order_date, c.name AS cust, c.city, p.name AS prod,
         i.quantity, i.unit_price, i.quantity * i.unit_price AS amt
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN customers  c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN products   p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE o.org_id = :org)
SELECT 'oct2026_total', sum(amt)::text FROM lines WHERE order_date BETWEEN '2026-10-01' AND '2026-10-31'
UNION ALL SELECT 'nov2026_total', sum(amt)::text FROM lines WHERE order_date BETWEEN '2026-11-01' AND '2026-11-30'
UNION ALL SELECT 'oct31', count(DISTINCT order_id)||' / '||sum(amt) FROM lines WHERE order_date = '2026-10-31'
UNION ALL SELECT 'dec2026_orders', count(DISTINCT order_id)::text FROM lines WHERE order_date >= '2026-12-01'
UNION ALL SELECT 'all_total / orders', sum(amt)||' / '||count(DISTINCT order_id) FROM lines
UNION ALL SELECT 'aov', round(sum(amt) / count(DISTINCT order_id), 2)::text FROM lines
UNION ALL (SELECT 'top_customer', cust||' = '||sum(amt) FROM lines GROUP BY cust ORDER BY sum(amt) DESC LIMIT 1)
UNION ALL (SELECT 'top_product', prod||' = '||sum(amt) FROM lines GROUP BY prod ORDER BY sum(amt) DESC LIMIT 3)
UNION ALL (SELECT 'top_city', city||' = '||sum(amt) FROM lines GROUP BY city ORDER BY sum(amt) DESC LIMIT 1)
UNION ALL SELECT 'inv1004', string_agg(prod||' x'||quantity||' @'||unit_price, '; ')||' total '||sum(amt) FROM lines WHERE order_no = 'INV-1004'
UNION ALL SELECT 'ayesha', count(DISTINCT order_id)||' / '||sum(amt) FROM lines WHERE cust ILIKE 'ayesha%'
UNION ALL SELECT 'never_sold', coalesce(string_agg(p.name, '; '), 'none') FROM products p
  WHERE p.org_id = :org AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
UNION ALL SELECT 'orders_whole_table (all companies)', count(*)::text FROM orders;
-- Deliberate wrong rule, expected to mismatch:
-- SELECT sum(amt) FROM lines WHERE order_date >= '2026-10-01' AND order_date < '2026-10-31';  -- 486290.00
