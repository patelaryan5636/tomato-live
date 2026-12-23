CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned_oldest
  ON orders(created_at, id)
  WHERE status = 'READY' AND rider_id IS NULL;
