ALTER TABLE offers
  ADD COLUMN IF NOT EXISTS dispatch_round INT NOT NULL DEFAULT 0
  CHECK (dispatch_round >= 0);

CREATE INDEX IF NOT EXISTS idx_offers_order_round_rider
  ON offers(order_id, dispatch_round, rider_id);
