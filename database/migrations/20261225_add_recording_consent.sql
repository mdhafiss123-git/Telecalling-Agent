BEGIN;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS recording_consent_confirmed_at TIMESTAMPTZ;

COMMIT;
