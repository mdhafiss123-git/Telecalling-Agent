# Outbound Voice AI Agent (Phase 1)

Starter monorepo for an outbound call console with campaign setup, contact ingestion, webhook ingestion, and lead classification.

## Structure
- database/schema.sql - PostgreSQL schema
- ackend/ - Node.js + Express API
- rontend/ - React + Vite + Tailwind Call Console

## Prerequisites
- Node.js 18+ (20+ recommended)
- PostgreSQL 14+

## 1) Database
Create a database and apply the schema:

`powershell
createdb telecalling
psql -d telecalling -f database/schema.sql
`

(Or run the SQL in your preferred Postgres client.)

## 2) Backend
`powershell
cd backend
Copy-Item ..\.env.example .env
# Edit .env with your DATABASE_URL and API keys
npm install
npm run dev
`

Backend runs on http://localhost:4000 by default (/health for status).

Notes:
- Exotel calls fail closed when required configuration is missing; explicit development simulation is documented below. Sarvam/LLM classification retains its existing fallback behavior.
- Contact upload accepts .csv or .xlsx with Name and Phone columns.
- Start endpoint accepts ready contacts and caps total active calls per in-process runner; provider outcomes arrive asynchronously by authenticated callback.

## 3) Frontend
`powershell
cd frontend
npm install
npm run dev
`

Frontend runs on http://localhost:5173 and proxies /api to the backend (see ite.config.js).

## API (Phase 1)
- POST /api/campaigns
- GET /api/campaigns/:id/contacts?filter=total|ready|called|interested|not_interested|uncertain
- POST /api/campaigns/:id/contacts/upload
- POST /api/campaigns/:id/contacts/bulk
- POST /api/campaigns/:id/start
- GET /api/campaigns/:id/summary
- GET /api/campaigns/:id/runs
- GET /api/leads?interest=yes|no|uncertain|all&search=
- GET /api/leads/:contactId/recording
- GET|HEAD /api/exotel/greeting?token=<EXOTEL_WEBHOOK_TOKEN>
- POST /api/webhooks/telephony/status
- POST /api/webhooks/telephony/transcript
- POST /api/webhooks/exotel/dtmf

## TODOs / Next phases
- Replace in-process queue with Redis/BullMQ worker.
- Connect the campaign pitch fields to the configured Exotel flow's Play/Voicebot applets for audible dynamic playback.
- Integrate Sarvam STT/TTS and recording storage.
- Add multi-tenant white-label config and retention jobs.

## Exotel outbound calls

Configure these backend environment variables before starting a real campaign:

- `EXOTEL_SID`, `EXOTEL_API_KEY`, and `EXOTEL_API_TOKEN`
- `EXOTEL_SUBDOMAIN` (for example, `api.in.exotel.com` for an India account; keep the host assigned to your Exotel account)
- `EXOTEL_CALLER_ID` or `EXOTEL_PHONE_NUMBER` with the assigned Exotel virtual number. If both are set, they must identify the same number.
- `EXOTEL_APP_ID` or `EXOTEL_FLOW_URL` for the App Bazaar voice flow
- `PUBLIC_BASE_URL` set to the HTTPS base URL of this Render backend
- `EXOTEL_WEBHOOK_TOKEN` set to a random secret of at least 32 characters

The backend sends `EXOTEL_WEBHOOK_TOKEN` as a query token on the Exotel `StatusCallback` URL and checks it on webhook requests. Do not share that callback URL publicly. Simulation is allowed only when both `EXOTEL_DEV_MODE=true` and `NODE_ENV=development`; it does not create an Exotel Call SID.

For an existing Supabase database, apply `database/migrations/20261224_add_orphan_processed_at.sql` and then `database/migrations/20261225_campaign_pitch_and_interest.sql` before deploying. Both migrations are additive and safe to rerun; they do not delete or reset existing rows. New database installs get these fields from `database/schema.sql`.

Campaign `pitch_mode`, `pitch_text`, and `pitch_audio_url` are sent in Exotel's `CustomField` for the configured flow to consume. The repository has no native dynamic TTS/audio playback integration: configure the App Bazaar flow's Play/Voicebot applets to read those fields and speak or play the pitch. Passing the values does not by itself make them audible.

The Call Flow must be published and configured in Exotel, including its Voicebot/Stream applet (if used), and the Exotel account must permit the selected caller ID and outbound destination. The backend uses the configured Exotel API host and the documented Connect endpoint; it does not retry timed-out/ambiguous call submissions.

The default flow callback is acknowledged and reconciled by Call SID, including callbacks arriving before the API response is stored. Exotel's documented extended callback fields (including `CustomField` and `ConversationDuration`) may not be present when `To` is omitted and no callback events are requested. In that case the callback still updates call state when its SID is known, but duration remains zero unless Exotel includes conversation duration; the Call Details API fallback is not implemented.

## Campaign pitch media, DTMF, and reporting

Set a random `DASHBOARD_API_TOKEN` of at least 32 characters on the backend. The Call Console requests it once per browser session; campaign, contact, lead, orphan, and recording APIs require its Bearer token. Do not put this token in a frontend build variable. Exotel greeting/status/DTMF requests continue to use the separate `EXOTEL_WEBHOOK_TOKEN`.

Audio file uploads use a private Supabase Storage bucket. Configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on the backend only; optionally set `SUPABASE_AUDIO_BUCKET` (defaults to `campaign-audio`) and create that private bucket in Supabase first. Uploads accept MP3/WAV files up to 5 MB and enforce mono 8 kHz MP3 or 8 kHz mono, 16-bit PCM WAV. The service-role key must never be exposed to the frontend.

Enter this endpoint in the Exotel Greeting applet's **Read Text like a robot** textbox, replacing the placeholders with the deployed HTTPS backend base URL and existing webhook secret:

`https://<deployed-backend-host>/api/exotel/greeting?token=<EXOTEL_WEBHOOK_TOKEN>`

The endpoint supports GET and HEAD, responds with the exact `Content-Type: text/plain`, and finds the campaign by CallSid or by matching the call's `contact_id` and `campaign_id` CustomField against the database. For TTS campaigns it returns the saved pitch text for Exotel's built-in TTS; uploaded audio is returned as a short-lived signed URL to the private bucket, and audio URL campaigns return their validated HTTPS MP3/WAV URL. To use an external TTS service when Exotel's built-in TTS cannot be used, configure `EXOTEL_TTS_FALLBACK_URL` (and optionally `EXOTEL_TTS_FALLBACK_TOKEN`) to an existing HTTPS endpoint that accepts JSON `{text, format, sample_rate_hz, channels, bit_depth}` and returns compatible MP3/WAV bytes. The fallback is off by default, incurs no service purchase, and its audio is validated and placed in private Supabase Storage.

For DTMF, configure a Gather action with **Method: POST**, **numDigits: 1**, **timeout: 5**, and action URL `https://<deployed-backend-host>/api/webhooks/exotel/dtmf?token=<EXOTEL_WEBHOOK_TOKEN>&attempt=1`. Keep the original CallSid in the flow; Exotel posts `DigitsPressed` and `CallSid` to the action URL, and the endpoint returns the next ExoML response. Retries use `attempt=2`. A Gather timeout does not call the action URL: Exotel falls through to the next verb, so a no-input event cannot be saved by this endpoint alone. Add an Exotel-supported timeout callback/action if uncertain/no-input outcomes must be recorded; otherwise use a timeout Say/Hangup branch and do not claim a stored no-input result. See the [official Gather documentation](https://developer.exotel.com/docs/exoml/verbs/gather).

Campaign start requires the operator to confirm both call consent and recording consent; the confirmation timestamp is stored per campaign. Before enabling recording, configure the Exotel Connect applet's **Record Call** setting (or the account's approved recording setting) and a Greeting disclosure that informs the customer and provides any required opt-out. Exotel provides RecordingUrl in the status callback or through the Call Details API. Leads & Reporting retrieves fresh provider recordings when needed and streams them only through an authenticated, consent-gated backend endpoint; it does not expose provider URLs. Apply `database/migrations/20261225_add_recording_consent.sql` to existing databases before deployment.

The deployed Exotel flow, exact provider hostname, account recording permissions, TTS fallback availability, and customer-side consent/disclosure text must be confirmed in the Exotel account. Tests use mocked provider responses and do not place live calls.
