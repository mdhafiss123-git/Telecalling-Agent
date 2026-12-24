BEGIN;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS pitch_audio_path TEXT;

ALTER TABLE campaigns
  DROP CONSTRAINT IF EXISTS campaigns_pitch_mode_check;

ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_pitch_mode_check
  CHECK (pitch_mode IN ('audio', 'audio_url', 'audio_upload', 'tts'));

ALTER TABLE campaigns
  DROP CONSTRAINT IF EXISTS campaigns_pitch_check;

ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_pitch_check
  CHECK (
    (pitch_mode = 'tts' AND pitch_text IS NOT NULL AND length(trim(pitch_text)) > 0)
    OR
    (pitch_mode IN ('audio', 'audio_url') AND pitch_audio_url IS NOT NULL AND length(trim(pitch_audio_url)) > 0)
    OR
    (pitch_mode = 'audio_upload' AND pitch_audio_path IS NOT NULL AND length(trim(pitch_audio_path)) > 0)
  );

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS pending_follow_up BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS interest_source TEXT NOT NULL DEFAULT 'none';

ALTER TABLE call_logs
  ADD COLUMN IF NOT EXISTS dtmf_input TEXT;

CREATE TABLE IF NOT EXISTS dtmf_events (
  id BIGSERIAL PRIMARY KEY,
  provider_call_sid TEXT NOT NULL,
  contact_id BIGINT REFERENCES contacts(id) ON DELETE SET NULL,
  campaign_id BIGINT REFERENCES campaigns(id) ON DELETE SET NULL,
  attempt_number INT NOT NULL DEFAULT 0 CHECK (attempt_number >= 0),
  event_type TEXT NOT NULL CHECK (event_type IN ('digit', 'invalid', 'timeout')),
  digits TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dtmf_events_idempotency
  ON dtmf_events (provider_call_sid, attempt_number, event_type, COALESCE(digits, ''));

CREATE INDEX IF NOT EXISTS idx_contacts_campaign_follow_up
  ON contacts (campaign_id, pending_follow_up)
  WHERE pending_follow_up = TRUE;

COMMIT;
