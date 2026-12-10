-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, every row has the same columns, and
-- some column or set of columns (the key) identifies each row.
--
-- What breaks it in staging.flat_sales:
--   * product_name, category, unit_price and quantity hold two values on six
--     rows, for example row 6 of INV-1004:
--       product_name 'Steel hex bolt M8x50 (box of 100), Switch socket 13A'
--       unit_price   '1450, 650'      quantity '3, 23'
--     That is a repeating group squeezed into one cell. You can't ask "how
--     many switch sockets did we sell?" without taking cells apart.
--   * unit_price and quantity are text, so '1450, 650' can't be added up and
--     nothing stops a typo such as '14S0'.
--   * The only key is the spreadsheet's row number, which says nothing about
--     the sale: it is just where the line happened to be typed.
--
-- The fix: one row per product per order, one typed value per cell. The key
-- is (org_id, order_no, product_name): an order never lists the same product
-- twice, so those three columns pick out exactly one line. The company comes
-- first in the key, as it will in every table from here on.
--
-- Everything else still repeats on every line (the customer, the category).
-- That is what 2NF fixes next.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  product_name   text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(12,2) NOT NULL,  -- rupees, two decimal places
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name)
);

COMMENT ON TABLE staging.sales_1nf IS
  '1NF: the flat sales with one product per row and one typed value per cell. Key: (org_id, order_no, product_name).';

-- Take each multi-valued cell apart. string_to_array splits '1450, 650' into
-- {'1450',' 650'}; unnest with four arrays walks them side by side, so the
-- first product gets the first category, price and quantity, and so on.
-- btrim removes the space after each comma, and the casts turn the text into
-- numbers (a cell that isn't a number makes the migration fail and roll back).
-- If the four lists on a row had different lengths, unnest would fill the gap
-- with NULL and a NOT NULL column would refuse it, so no line is lost silently.
INSERT INTO staging.sales_1nf
  (org_id, order_no, product_name, order_date, customer_name, customer_email, customer_city, category, unit_price, quantity)
SELECT f.org_id,
       f.order_no,
       btrim(cell.product_name),
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       btrim(cell.category),
       btrim(cell.unit_price)::numeric(12,2),
       btrim(cell.quantity)::integer
  FROM staging.flat_sales AS f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ','),
         string_to_array(f.category, ','),
         string_to_array(f.unit_price, ','),
         string_to_array(f.quantity, ',')
       ) AS cell(product_name, category, unit_price, quantity);
