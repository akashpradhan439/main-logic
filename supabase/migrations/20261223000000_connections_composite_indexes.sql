-- Composite indexes to accelerate GET /connections/requests (status = 'pending')
-- and status-filtered GET /connections queries per user without BitmapAnd or seq scans.
CREATE INDEX IF NOT EXISTS idx_connections_addressee_status
  ON connections (addressee_id, status);

CREATE INDEX IF NOT EXISTS idx_connections_requester_status
  ON connections (requester_id, status);
