-- One checkout for a hold, and potentially several gateway attempts per checkout.
-- This status records the signed capture notification, independent of the booking decision.
CREATE TABLE orders (
  id TEXT PRIMARY KEY NOT NULL,
  hold_id TEXT NOT NULL UNIQUE REFERENCES holds(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started','paid','cancelled')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE payments (
  id TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  decision TEXT NOT NULL CHECK (decision IN ('booked','refund','failed')),
  reason TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  UNIQUE (id, amount_paise)
) STRICT;
CREATE UNIQUE INDEX one_winning_payment ON payments(order_id) WHERE decision = 'booked';
CREATE UNIQUE INDEX one_booking_per_payment ON bookings(payment_id) WHERE payment_id IS NOT NULL;

-- Referencing the pair enforces a full refund for the exact captured amount.
CREATE TABLE refunds (
  idempotency_key TEXT PRIMARY KEY NOT NULL,
  payment_id TEXT NOT NULL UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  gateway_ref TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','processed')),
  requested_at INTEGER NOT NULL,
  processed_at INTEGER,
  FOREIGN KEY (payment_id, amount_paise) REFERENCES payments(id, amount_paise),
  CHECK (status != 'processed' OR (gateway_ref IS NOT NULL AND processed_at IS NOT NULL))
) STRICT;

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY NOT NULL,
  event_type TEXT NOT NULL,
  payment_id TEXT REFERENCES payments(id),
  received_at INTEGER NOT NULL
) STRICT;

-- The office can read the payment lifecycle without duplicating checkout status or booking data.
CREATE VIEW payment_register AS
  SELECT o.id AS order_id, o.hold_id, b.ref AS booking_ref,
         p.id AS payment_number, COALESCE(p.amount_paise, o.amount_paise) AS amount_paise,
         CASE WHEN p.decision = 'failed' THEN 'failed' ELSE o.status END AS status,
         p.decision, r.status AS refund_status
  FROM orders o LEFT JOIN payments p ON p.order_id=o.id
  LEFT JOIN bookings b ON b.payment_id=p.id
  LEFT JOIN refunds r ON r.payment_id=p.id;
