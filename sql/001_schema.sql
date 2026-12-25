-- Jewellery marketplace. Money is integer paise, weight is integer milligrams, time is timestamptz.

CREATE SEQUENCE customer_no START 501; CREATE SEQUENCE vendor_no START 201; CREATE SEQUENCE product_no START 501;
CREATE SEQUENCE order_no START 2151;   CREATE SEQUENCE ticket_no START 601; CREATE SEQUENCE batch_no START 13;

CREATE TYPE sub_status AS ENUM ('awaiting','accepted','preparing','ready_pickup','ready_dispatch','dispatched','completed',
  'rejected','expired','cancelled','no_show','delivery_failed','return_requested','returned');

-- People and access ---------------------------------------------------------
CREATE TABLE customers (
  id text PRIMARY KEY DEFAULT 'C' || nextval('customer_no'), name text NOT NULL DEFAULT '', phone text UNIQUE, email text UNIQUE,
  area text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Suspended','Blocked','Deleted')),
  notify jsonb NOT NULL DEFAULT '{"orders":true,"offers":false,"rates":false}', photo_consent_at timestamptz, joined_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'Deleted' OR phone IS NOT NULL OR email IS NOT NULL));
CREATE TABLE addresses (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, customer_id text NOT NULL REFERENCES customers ON DELETE CASCADE,
  name text NOT NULL, line text NOT NULL, area text NOT NULL, pin text NOT NULL CHECK (pin ~ '^[1-9][0-9]{5}$'), phone text NOT NULL, is_default boolean NOT NULL DEFAULT false);
CREATE UNIQUE INDEX one_default_address ON addresses (customer_id) WHERE is_default;

CREATE TABLE vendors (
  id text PRIMARY KEY DEFAULT 'V' || nextval('vendor_no'), shop text NOT NULL DEFAULT '', owner text NOT NULL DEFAULT '', phone text NOT NULL UNIQUE,
  address text NOT NULL DEFAULT '', area text NOT NULL DEFAULT '', pin text, lat double precision, lng double precision, gstin text UNIQUE,
  sells text[] NOT NULL DEFAULT '{}' CHECK (sells <@ ARRAY['Gold and silver','Certified diamonds','Imitation']),
  status text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Pending review','Changes requested','Active','Suspended','Rejected')), note text,
  commission_pct numeric(5,2) CHECK (commission_pct BETWEEN 0 AND 30), about text NOT NULL DEFAULT '', hours text NOT NULL DEFAULT '10:30 am to 8:30 pm',
  open_days text[] NOT NULL DEFAULT '{Mon,Tue,Wed,Thu,Fri,Sat}', holidays date[] NOT NULL DEFAULT '{}', slots text[] NOT NULL DEFAULT '{11 am to 1 pm,5 pm to 8 pm}',
  slot_capacity int NOT NULL DEFAULT 3 CHECK (slot_capacity > 0), prep_hours int NOT NULL DEFAULT 4 CHECK (prep_hours BETWEEN 1 AND 72),
  pickup boolean NOT NULL DEFAULT true, delivery boolean NOT NULL DEFAULT false, taking_orders boolean NOT NULL DEFAULT true,
  payout_account text, -- reference at the payment gateway; bank numbers are never stored here
  notify jsonb NOT NULL DEFAULT '{"stock":true,"payouts":true,"approvals":true}', joined_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE roles (name text PRIMARY KEY, areas text[] NOT NULL);
CREATE TABLE staff (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, password_hash text, role text NOT NULL REFERENCES roles,
  active boolean NOT NULL DEFAULT true, failed_logins int NOT NULL DEFAULT 0, locked_until timestamptz, last_login_at timestamptz);
CREATE TABLE staff_tokens (token_hash text PRIMARY KEY, staff_id bigint NOT NULL REFERENCES staff ON DELETE CASCADE, expires_at timestamptz NOT NULL, used_at timestamptz);

CREATE TABLE otp_codes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, audience text NOT NULL CHECK (audience IN ('customer','vendor')), contact text NOT NULL,
  code_hash text NOT NULL, attempts int NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON otp_codes (audience, contact, created_at DESC);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('customer','vendor','staff')), subject_id text NOT NULL,
  ip text, agent text, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
CREATE INDEX ON sessions (kind, subject_id);
CREATE TABLE login_events (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, kind text NOT NULL, who text NOT NULL, result text NOT NULL, ip text, agent text, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE devices (token text PRIMARY KEY, kind text NOT NULL, subject_id text NOT NULL, platform text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_kind text NOT NULL, owner_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('vendor_document','product_photo','shop_photo','try_on_photo','try_on_result','return_photo','expense')),
  mime text NOT NULL, bytes int NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), delete_after timestamptz);
CREATE TABLE vendor_documents (
  vendor_id text NOT NULL REFERENCES vendors ON DELETE CASCADE, name text NOT NULL, file_id uuid REFERENCES files ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'Waiting' CHECK (state IN ('Waiting','Verified','Rejected')), reason text, PRIMARY KEY (vendor_id, name));

-- Catalogue -----------------------------------------------------------------
CREATE TABLE categories (name text PRIMARY KEY, photo_tip text NOT NULL DEFAULT '', try_on boolean NOT NULL DEFAULT false, commission_pct numeric(5,2) CHECK (commission_pct BETWEEN 0 AND 30), active boolean NOT NULL DEFAULT true);
CREATE TABLE subcategories (category text NOT NULL REFERENCES categories ON UPDATE CASCADE, name text NOT NULL, active boolean NOT NULL DEFAULT true, PRIMARY KEY (category, name));
CREATE TABLE brands (name text PRIMARY KEY, active boolean NOT NULL DEFAULT true);
CREATE TABLE attributes (name text PRIMARY KEY, accepts text NOT NULL, required boolean NOT NULL DEFAULT false);
CREATE TABLE metal_rates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, metal text NOT NULL CHECK (metal IN ('22K gold','18K gold','925 silver')),
  paise_per_gram bigint NOT NULL CHECK (paise_per_gram > 0), set_by text NOT NULL, set_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON metal_rates (metal, set_at DESC, id DESC);

CREATE TABLE products (
  id text PRIMARY KEY DEFAULT 'P' || nextval('product_no'), vendor_id text NOT NULL REFERENCES vendors, name text NOT NULL, description text NOT NULL DEFAULT '',
  brand text REFERENCES brands ON UPDATE CASCADE, category text NOT NULL REFERENCES categories ON UPDATE CASCADE, subcategory text, kind text NOT NULL,
  metal text NOT NULL CHECK (metal IN ('22K gold','18K gold','925 silver','Imitation')),
  weight_mg int NOT NULL DEFAULT 0, gross_weight_mg int, making_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (making_pct BETWEEN 0 AND 40), stones bigint NOT NULL DEFAULT 0 CHECK (stones >= 0),
  fixed_price bigint NOT NULL DEFAULT 0, diamond jsonb, height_mm numeric, width_mm numeric, photos uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'Pending approval' CHECK (status IN ('Pending approval','Changes requested','Active','Paused','Rejected','Archived')),
  note text, flag text, try_on boolean NOT NULL DEFAULT false, featured boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT imitation_or_rated CHECK (CASE WHEN metal = 'Imitation' THEN fixed_price > 0 AND weight_mg = 0 AND making_pct = 0 AND stones = 0 AND diamond IS NULL ELSE weight_mg > 0 AND fixed_price = 0 END),
  CONSTRAINT honest_imitation CHECK (metal <> 'Imitation' OR name !~* '\m(gold|silver|diamond|22k|18k|hallmark)'),
  CONSTRAINT diamond_in_gold CHECK (diamond IS NULL OR (metal IN ('22K gold','18K gold') AND diamond ?& ARRAY['carat','colour','clarity','cut','lab','origin'])),
  FOREIGN KEY (category, subcategory) REFERENCES subcategories (category, name) ON UPDATE CASCADE);
CREATE INDEX ON products (vendor_id); CREATE INDEX ON products (status, category);

-- on_hand counts pieces in the shop; held counts those reserved by an open checkout.
CREATE TABLE variants (
  sku text PRIMARY KEY, product_id text NOT NULL REFERENCES products ON DELETE CASCADE, label text NOT NULL, gem text NOT NULL DEFAULT '#cfe4f2',
  on_hand int NOT NULL DEFAULT 0, held int NOT NULL DEFAULT 0, low_at int NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true,
  CONSTRAINT never_oversold CHECK (held >= 0 AND on_hand >= held));
CREATE INDEX ON variants (product_id);
-- One row per gold piece. A hallmark ID or diamond certificate can never exist twice.
CREATE TABLE pieces (
  huid text PRIMARY KEY CHECK (huid ~ '^[A-Z0-9]{6}$'), sku text NOT NULL REFERENCES variants ON UPDATE CASCADE, certificate text UNIQUE,
  state text NOT NULL DEFAULT 'In stock' CHECK (state IN ('In stock','Held','Sold','Removed')), checkout_id uuid);
CREATE INDEX ON pieces (sku, state);
CREATE TABLE stock_moves (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sku text NOT NULL REFERENCES variants ON UPDATE CASCADE, change int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('Sale','Addition','Correction','Damaged','Return')), reason text NOT NULL, huid text, by_whom text NOT NULL,
  review text NOT NULL DEFAULT 'OK' CHECK (review IN ('OK','Needs review','Reviewed')), at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON stock_moves (sku, at DESC);

-- Shopping ------------------------------------------------------------------
CREATE TABLE wishlist (customer_id text REFERENCES customers ON DELETE CASCADE, product_id text REFERENCES products ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (customer_id, product_id));
CREATE TABLE recent_views (customer_id text REFERENCES customers ON DELETE CASCADE, product_id text REFERENCES products ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (customer_id, product_id));
CREATE TABLE cart_items (customer_id text REFERENCES customers ON DELETE CASCADE, sku text REFERENCES variants ON UPDATE CASCADE ON DELETE CASCADE, qty int NOT NULL CHECK (qty BETWEEN 1 AND 10), at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (customer_id, sku));
CREATE TABLE coupons (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z0-9]{4,12}$'), label text NOT NULL, amount_off bigint CHECK (amount_off > 0), making_pct_off numeric(5,2) CHECK (making_pct_off BETWEEN 1 AND 100), min_goods bigint NOT NULL DEFAULT 0,
  funded_by text NOT NULL CHECK (funded_by IN ('Marketplace','Vendor')), vendor_id text REFERENCES vendors, use_limit int NOT NULL, used int NOT NULL DEFAULT 0, per_customer int NOT NULL DEFAULT 1,
  ends_at timestamptz NOT NULL, active boolean NOT NULL DEFAULT false, CHECK ((amount_off IS NULL) <> (making_pct_off IS NULL)), CHECK (funded_by <> 'Vendor' OR vendor_id IS NOT NULL OR NOT active), CHECK (used <= use_limit));

-- A checkout freezes prices and holds stock until it is paid or expires.
CREATE TABLE checkouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id text NOT NULL REFERENCES customers, status text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Paid','Expired','Cancelled')),
  goods bigint NOT NULL, discount bigint NOT NULL DEFAULT 0, delivery bigint NOT NULL DEFAULT 0, total bigint NOT NULL CHECK (total > 0), coupon text REFERENCES coupons,
  address jsonb, pan_encrypted text, money_rules jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
CREATE UNIQUE INDEX one_open_checkout ON checkouts (customer_id) WHERE status = 'Open';
CREATE INDEX ON checkouts (expires_at) WHERE status = 'Open';
CREATE TABLE checkout_shops (
  checkout_id uuid REFERENCES checkouts ON DELETE CASCADE, vendor_id text REFERENCES vendors, mode text NOT NULL CHECK (mode IN ('Pickup','Delivery')), slot text, slot_date date,
  goods bigint NOT NULL, making bigint NOT NULL, vendor_discount bigint NOT NULL, platform_discount bigint NOT NULL, delivery bigint NOT NULL, commission_pct numeric NOT NULL, PRIMARY KEY (checkout_id, vendor_id));
CREATE TABLE checkout_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, checkout_id uuid NOT NULL REFERENCES checkouts ON DELETE CASCADE, vendor_id text NOT NULL, sku text NOT NULL REFERENCES variants ON UPDATE CASCADE, qty int NOT NULL,
  rate bigint NOT NULL, price jsonb NOT NULL, unit_total bigint NOT NULL);
ALTER TABLE pieces ADD FOREIGN KEY (checkout_id) REFERENCES checkouts;

CREATE TABLE payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, checkout_id uuid NOT NULL REFERENCES checkouts, gateway text NOT NULL, gateway_order_id text NOT NULL UNIQUE, gateway_payment_id text UNIQUE,
  method text NOT NULL, amount bigint NOT NULL, status text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Paid','Failed','Refund due','Refunded')),
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, matched_at timestamptz, bank_ref text);
CREATE INDEX ON payments (checkout_id);
CREATE TABLE gateway_events (id text PRIMARY KEY, type text NOT NULL, payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now());

-- Orders --------------------------------------------------------------------
CREATE TABLE orders (
  id text PRIMARY KEY DEFAULT 'SM' || nextval('order_no'), customer_id text NOT NULL REFERENCES customers, checkout_id uuid UNIQUE REFERENCES checkouts,
  payment_id bigint UNIQUE REFERENCES payments, coupon text, total bigint NOT NULL, method text NOT NULL, placed_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON orders (customer_id, placed_at DESC); CREATE INDEX ON orders (placed_at DESC);
CREATE TABLE payout_batches (
  id text PRIMARY KEY DEFAULT 'B' || nextval('batch_no'), status text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Approved','Paid')),
  created_by text NOT NULL, approved_by text, bank_ref text, created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, CONSTRAINT two_people CHECK (approved_by IS NULL OR approved_by <> created_by));
CREATE TABLE sub_orders (
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders, vendor_id text NOT NULL REFERENCES vendors, status sub_status NOT NULL DEFAULT 'awaiting',
  mode text NOT NULL CHECK (mode IN ('Pickup','Delivery')), slot text, slot_date date, address jsonb, goods bigint NOT NULL, making bigint NOT NULL, vendor_discount bigint NOT NULL, platform_discount bigint NOT NULL, delivery bigint NOT NULL,
  customer_pays bigint NOT NULL, commission_pct numeric NOT NULL, commission_base bigint NOT NULL, commission bigint NOT NULL, commission_gst bigint NOT NULL, gateway_fee bigint NOT NULL, gateway_paid_by text NOT NULL,
  tds bigint NOT NULL, tcs bigint NOT NULL, vendor_net bigint NOT NULL, platform_net bigint NOT NULL,
  reason text, courier_ref text, code_encrypted text, code_attempts int NOT NULL DEFAULT 0, placed_at timestamptz NOT NULL DEFAULT now(), respond_by timestamptz NOT NULL, ready_at timestamptz, completed_at timestamptz,
  payout text NOT NULL DEFAULT 'Not due' CHECK (payout IN ('Not due','On hold','Payable','Paid')), batch_id text REFERENCES payout_batches);
CREATE INDEX ON sub_orders (vendor_id, status); CREATE INDEX ON sub_orders (order_id); CREATE INDEX ON sub_orders (respond_by) WHERE status = 'awaiting'; CREATE INDEX ON sub_orders (payout, completed_at);
CREATE TABLE order_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sub_order_id text NOT NULL REFERENCES sub_orders, product_id text NOT NULL REFERENCES products, sku text NOT NULL REFERENCES variants ON UPDATE CASCADE,
  name text NOT NULL, label text NOT NULL, gem text NOT NULL, kind text NOT NULL, metal text NOT NULL, weight_mg int NOT NULL, making_pct numeric(5,2) NOT NULL, diamond jsonb, rate bigint NOT NULL, price jsonb NOT NULL, unit_total bigint NOT NULL, qty int NOT NULL,
  huids text[] NOT NULL DEFAULT '{}', certificates text[] NOT NULL DEFAULT '{}');
CREATE INDEX ON order_lines (sub_order_id);
CREATE TABLE order_events (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sub_order_id text NOT NULL REFERENCES sub_orders, text text NOT NULL, by_whom text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON order_events (sub_order_id);
CREATE TABLE refunds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sub_order_id text UNIQUE REFERENCES sub_orders, payment_id bigint REFERENCES payments, amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Sending','Refunded','Failed')), reason text NOT NULL, gateway_ref text, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz);
CREATE TABLE returns (
  sub_order_id text PRIMARY KEY REFERENCES sub_orders, reason text NOT NULL, photos uuid[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'Requested' CHECK (status IN ('Requested','Disputed','Accepted','Declined')), note text, at timestamptz NOT NULL DEFAULT now());

-- Everything else -----------------------------------------------------------
CREATE TABLE reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, product_id text NOT NULL REFERENCES products, customer_id text NOT NULL REFERENCES customers, sub_order_id text REFERENCES sub_orders, stars int NOT NULL CHECK (stars BETWEEN 1 AND 5),
  text text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'Published' CHECK (status IN ('Published','Held','Removed')), why text, at timestamptz NOT NULL DEFAULT now(), UNIQUE (sub_order_id, product_id));
CREATE INDEX ON reviews (product_id);
CREATE TABLE tickets (
  id text PRIMARY KEY DEFAULT 'T' || nextval('ticket_no'), from_kind text NOT NULL CHECK (from_kind IN ('customer','vendor')), from_id text NOT NULL, topic text NOT NULL, subject text NOT NULL, about text NOT NULL DEFAULT '',
  priority text NOT NULL DEFAULT 'Normal' CHECK (priority IN ('High','Normal','Low')), status text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Waiting on customer','Escalated','Closed')), owner text, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON tickets (from_kind, from_id);
CREATE TABLE ticket_messages (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, ticket_id text NOT NULL REFERENCES tickets ON DELETE CASCADE, by_kind text NOT NULL, by_name text NOT NULL, text text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, kind text NOT NULL, subject_id text NOT NULL, title text NOT NULL, body text NOT NULL, ref text, read_at timestamptz, sent_at timestamptz, attempts int NOT NULL DEFAULT 0, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON notifications (kind, subject_id, at DESC); CREATE INDEX ON notifications (id) WHERE sent_at IS NULL;
CREATE TABLE message_templates (name text PRIMARY KEY, audience text NOT NULL, via text NOT NULL, body text NOT NULL);
CREATE TABLE banners (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title text NOT NULL, place text NOT NULL, active boolean NOT NULL DEFAULT false);
CREATE TABLE policies (name text PRIMARY KEY, body text NOT NULL, state text NOT NULL DEFAULT 'Draft' CHECK (state IN ('Draft','Published')), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE try_ons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id text NOT NULL REFERENCES customers, sku text NOT NULL REFERENCES variants ON UPDATE CASCADE, photo_id uuid REFERENCES files ON DELETE SET NULL, result_id uuid REFERENCES files ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'Working' CHECK (status IN ('Working','Ready','Failed')), error text, provider_ref text, ms int, cost bigint NOT NULL DEFAULT 0, saved boolean NOT NULL DEFAULT false, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON try_ons (customer_id, at DESC); CREATE INDEX ON try_ons (at);
CREATE TABLE expenses (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, category text NOT NULL, note text NOT NULL, amount bigint NOT NULL CHECK (amount > 0), spent_on date NOT NULL, by_whom text NOT NULL, file_id uuid REFERENCES files);
CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL);
CREATE TABLE audit_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, who text NOT NULL, action text NOT NULL, target text NOT NULL, reason text, detail jsonb, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON audit_log (at DESC);

-- History that money and disputes depend on can be added to, never rewritten.
CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '% cannot be changed or deleted', TG_TABLE_NAME; END $$;
CREATE TRIGGER audit_is_final BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER events_are_final BEFORE UPDATE OR DELETE ON order_events FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER rates_are_final BEFORE UPDATE OR DELETE ON metal_rates FOR EACH ROW EXECUTE FUNCTION refuse_change();

INSERT INTO settings VALUES
 ('money', '{"commissionPct":2,"basis":"after_discount","gstOnFeesPct":18,"gatewayPct":2,"gatewayPaidBy":"vendor","tdsPct":0.1,"tcsPct":0.5}'),
 ('timers', '{"checkoutMin":10,"respondMin":15,"pickupHoldHours":48,"returnDays":7,"rateMaxHours":24}'),
 ('tryOn', '{"on":true,"daily":10,"retries":2,"keepDays":7,"costPaise":120,"minWidth":800}'),
 ('platform', '{"city":"Pune","pinPrefix":"411","deliveryFee":19900,"autoRefund":true}');
INSERT INTO roles VALUES ('Super admin','{Orders,Refunds,Vendors,Catalogue,Finance,Payouts,Support,Try-on,Staff access}'),('Finance','{Orders,Refunds,Finance,Payouts}'),
 ('Support','{Orders,Support}'),('Catalogue','{Catalogue,Try-on}'),('Operations','{Orders,Vendors,Support}');

-- Same formula as src/rules.ts, used only for sorting and price filters. A test compares the two.
CREATE VIEW current_rates AS SELECT DISTINCT ON (metal) metal, paise_per_gram, set_at, set_by FROM metal_rates ORDER BY metal, set_at DESC, id DESC;
CREATE VIEW priced_products AS
 SELECT p.*, x.before + round(x.before * 3 / 100.0)::bigint AS price, CASE WHEN p.metal = 'Imitation' THEN 'Imitation' WHEN p.diamond IS NOT NULL THEN 'Certified diamond' ELSE 'Gold and silver' END AS type
 FROM products p LEFT JOIN current_rates r ON r.metal = p.metal
 CROSS JOIN LATERAL (SELECT round(p.weight_mg::numeric * coalesce(r.paise_per_gram, 0) / 1000)::bigint AS metal_value) m
 CROSS JOIN LATERAL (SELECT p.fixed_price + m.metal_value + round(m.metal_value * p.making_pct / 100)::bigint + p.stones AS before) x;

INSERT INTO message_templates (name, audience, via, body) VALUES
 ('New order','Vendor','Push, SMS','New order {order}. Accept within {minutes} minutes or it will be refunded.'),
 ('Order ended','Vendor','Push','Order {order} has ended: {reason}.'),
 ('Return requested','Vendor','Push, SMS','The customer wants to return {order}: {reason}.'),
 ('Low stock','Vendor','Push','{name}, {label}: {left} left.'),
 ('Shop status','Vendor','Push, SMS','Your shop is now: {status}. {reason}'),
 ('Product review','Vendor','Push','{name} is now: {status}. {reason}'),
 ('Payout sent','Vendor','Push, Email','{amount} is on its way to your bank. Reference {ref}.'),
 ('Order accepted','Customer','Push, SMS','{shop} accepted your order {order}. We will tell you when it is ready.'),
 ('Pickup code','Customer','Push, SMS','Your order {order} is ready at {shop}. Show code {code} to collect it.'),
 ('Delivery code','Customer','Push, SMS','Order {order} is on its way. Check the seal, then give the courier code {code}.'),
 ('Order completed','Customer','Push','You have received {order} from {shop}. Tell others what you think of it.'),
 ('Refund started','Customer','Push, SMS','{shop} could not complete {order}, or you returned it. We are sending back {amount}.'),
 ('Refund sent','Customer','Push, Email','We sent {amount} back to your {method}. Banks usually take 5 to 7 working days.'),
 ('Late payment','Customer','Push, SMS','Your payment of {amount} arrived after the price hold ended, so we are sending it back.'),
 ('Return declined','Customer','Push, SMS','The return of {order} was declined: {reason}.'),
 ('Support replied','Customer','Push, Email','There is a new reply on ticket {ticket}.');
