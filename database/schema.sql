-- Outbound Voice AI Agent (Phase 1) schema
-- Requires PostgreSQL 14+

BEGIN;

CREATE TABLE IF NOT EXISTS campaigns (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  pitch_mode TEXT NOT NULL CHECK (pitch_mode IN ('audio', 'tts')),
  pitch_text TEXT,
  pitch_audio_url TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'completed')),
  max_retries INT NOT NULL DEFAULT 1 CHECK (max_retries >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaigns_pitch_check CHECK (
    (pitch_mode = 'tts' AND pitch_text IS NOT NULL AND length(trim(pitch_text)) > 0)
    OR
    (pitch_mode = 'audio' AND pitch_audio_url IS NOT NULL AND length(trim(pitch_audio_url)) > 0)
  )
);

CREATE TABLE IF NOT EXISTS contacts (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT,
  phone_e164 TEXT NOT NULL,
  call_status TEXT NOT NULL DEFAULT 'ready' CHECK (call_status IN ('ready', 'dialing', 'completed', 'failed')),
  interest_status TEXT NOT NULL DEFAULT 'unclassified' CHECK (interest_status IN ('yes', 'no', 'uncertain', 'unclassified')),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, phone_e164)
);

CREATE TABLE IF NOT EXISTS call_logs (
  id BIGSERIAL PRIMARY KEY,
  contact_id BIGINT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  provider_call_sid TEXT UNIQUE,
  status TEXT,
  duration_sec INT NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  recording_url TEXT,
  transcript TEXT,
  classification_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orphan_webhooks (
  id BIGSERIAL PRIMARY KEY,
  provider_call_sid TEXT,
  event_type TEXT,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

ALTER TABLE orphan_webhooks ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contacts_campaign_status ON contacts (campaign_id, call_status, interest_status);
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts (phone_e164);
CREATE INDEX IF NOT EXISTS idx_call_logs_contact_created ON call_logs (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_logs_provider_sid ON call_logs (provider_call_sid);
CREATE INDEX IF NOT EXISTS idx_orphan_webhooks_sid ON orphan_webhooks (provider_call_sid, received_at DESC);

COMMIT;
