-- Migration 001: initial schema
-- Creates all tables needed for phases 1-9.
-- Each phase's tables are grouped with a comment.
-- This whole file runs in one transaction managed by migrate.js.

-- ─── Extensions ───────────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()

-- ─── Users (M1) ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT        NOT NULL UNIQUE,
  password_hash TEXT        NOT NULL,
  role          TEXT        NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          TEXT        NOT NULL,
  -- Saved drop location for customers (optional)
  lat           NUMERIC(10,7),
  lng           NUMERIC(10,7),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Riders (M3, M4) ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS riders (
  id           UUID    PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity     INT     NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_count INT     NOT NULL DEFAULT 0 CHECK (active_count >= 0 AND active_count <= capacity)
);

-- ─── Orders (M2) ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS orders (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    UUID        NOT NULL REFERENCES users(id),
  restaurant_id  UUID        NOT NULL REFERENCES users(id),
  rider_id       UUID        REFERENCES riders(id),
  status         TEXT        NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status TEXT        NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING','PAID','FAILED')),
  items          JSONB       NOT NULL DEFAULT '[]',
  total          NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  pickup_lat     NUMERIC(10,7),
  pickup_lng     NUMERIC(10,7),
  drop_lat       NUMERIC(10,7) NOT NULL,
  drop_lng       NUMERIC(10,7) NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_orders_customer    ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant  ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_status      ON orders(status);

-- ─── Order events log ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS order_events (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID        NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event      TEXT        NOT NULL,
  actor_id   UUID,
  data       JSONB       NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id);

-- ─── Idempotency keys (M2) ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID        NOT NULL REFERENCES users(id),
  key         TEXT        NOT NULL,
  body_hash   TEXT        NOT NULL,
  response    JSONB       NOT NULL DEFAULT '{}',
  status_code INT         NOT NULL DEFAULT 201,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, key)
);

-- ─── Offers (M4) ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS offers (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID        NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id   UUID        NOT NULL REFERENCES riders(id),
  status     TEXT        NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only one PENDING offer per order at a time
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_order_pending
  ON offers(order_id) WHERE status = 'PENDING';

-- Only one ACCEPTED offer per order ever
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_order_accepted
  ON offers(order_id) WHERE status = 'ACCEPTED';

CREATE INDEX IF NOT EXISTS idx_offers_rider ON offers(rider_id);

-- ─── Payment webhook events (M6) ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id    TEXT        PRIMARY KEY,   -- provider's event id
  order_id    UUID        NOT NULL REFERENCES orders(id),
  amount      NUMERIC(12,2) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
