-- Manual hold: admin-created closed trips stay off the weighbridge until Push/Sync.
-- Also applied at runtime by admin-api ensureReleaseColumn().

ALTER TABLE remote_trips
  ADD COLUMN IF NOT EXISTS hold_until_push BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE remote_trips
  ADD COLUMN IF NOT EXISTS sync_released_at TIMESTAMPTZ;

COMMENT ON COLUMN remote_trips.hold_until_push IS
  'When true, trip stays hidden from on-prem PC until POST /remote-trips/push';
COMMENT ON COLUMN remote_trips.sync_released_at IS
  'Set when an admin explicitly pushes the trip; prevents out-time worker re-park';

CREATE INDEX IF NOT EXISTS idx_remote_trips_hold_until_push
  ON remote_trips (created_at DESC)
  WHERE hold_until_push = true;
