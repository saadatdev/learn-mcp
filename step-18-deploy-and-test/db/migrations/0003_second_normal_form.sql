-- 0003: second normal form (2NF).
--
-- The rule: the table is in 1NF, and every column that isn't part of the key
-- depends on the WHOLE key, not on just part of it. (It only matters when the
-- key has more than one column, as ours does.)
--
-- staging.sales_1nf has the key (org_id, order_no, product_name). Within one
-- company, ask of each other column: "to know this, do I need the order, the
-- product, or both?"
--   * order_date, customer_name, customer_email, customer_city: the order
--     alone. They are the same on every line of INV-1004, so they are typed
--     again for each product on it.
--   * category: the product alone. 'Hex nut M8 (box of 100)' is a fastener on
--     every order it appears on (or should be: two rows say 'Fastners').
--   * quantity and unit_price: both. How many hex nuts, at what price, on
--     THIS order. Only these two stay with the order line.
--
-- The fix: split by what each fact depends on.
--   orders_2nf       key (org_id, order_no)                the order's facts
--   products_2nf     key (org_id, product_name)            the product's facts
--   order_lines_2nf  key (org_id, order_no, product_name)  quantity and price
--
-- Foreign keys tie the lines to their order and product. They include org_id,
-- so a line can only point at an order and a product of its own company.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
  org_id       text          NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  list_price   numeric(12,2) NOT NULL,  -- today's catalog price (see below)
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL,
  unit_price   numeric(12,2) NOT NULL,  -- the price on this order, which can differ from list_price
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

COMMENT ON TABLE staging.orders_2nf IS '2NF: one row per order. Still repeats the customer on every order (3NF fixes that).';
COMMENT ON TABLE staging.products_2nf IS '2NF: one row per product, with its category and current catalog price.';
COMMENT ON TABLE staging.order_lines_2nf IS '2NF: one row per product on an order: only the facts that need both the order and the product.';

-- Cleaning is part of the move. products_2nf allows one category per product,
-- so the two 'Fastners' lines would give 'Hex nut M8 (box of 100)' a second
-- category and the primary key would refuse it (duplicate key, error 23505).
-- The new key found the typo for us. Fix the spelling, then carry on.
UPDATE staging.sales_1nf SET category = 'Fasteners' WHERE category = 'Fastners';

-- One row per order. DISTINCT collapses the repeated lines; if an order had two
-- different dates or customers, it would give two rows and the key would stop
-- the migration rather than pick one at random.
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf;

-- One row per product. The spreadsheet has no catalog, only what each line was
-- sold for, so the catalog price is the price on the product's latest sale
-- (the steel hex bolt went from 1450 to 1600 in July, so its list price is 1600).
INSERT INTO staging.products_2nf (org_id, product_name, category, list_price)
SELECT DISTINCT s.org_id, s.product_name, s.category,
       (SELECT latest.unit_price
          FROM staging.sales_1nf AS latest
         WHERE latest.org_id = s.org_id AND latest.product_name = s.product_name
         ORDER BY latest.order_date DESC, latest.order_no DESC
         LIMIT 1)
  FROM staging.sales_1nf AS s;

-- What's left on each line: the facts that need both the order and the product.
INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, quantity, unit_price)
SELECT org_id, order_no, product_name, quantity, unit_price
  FROM staging.sales_1nf;
