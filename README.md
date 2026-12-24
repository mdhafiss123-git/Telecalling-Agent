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
- POST /api/campaigns/:id/contacts/upload
- POST /api/campaigns/:id/start
- GET /api/campaigns/:id/summary
- GET /api/campaigns/:id/runs
- GET /api/leads?interest=yes|no|uncertain|all&search=
- POST /api/webhooks/telephony/status
- POST /api/webhooks/telephony/transcript

## TODOs / Next phases
- Replace in-process queue with Redis/BullMQ worker.
- Connect the campaign pitch fields to the configured Exotel flow's Play/Voicebot applets for audible dynamic playback.
- Integrate Sarvam STT/TTS and recording storage.
- Add auth, multi-tenant white-label config, and retention jobs.

## Exotel outbound calls

Configure these backend environment variables before starting a real campaign:

- `EXOTEL_SID`, `EXOTEL_API_KEY`, and `EXOTEL_API_TOKEN`
- `EXOTEL_SUBDOMAIN` (for example, `api.in.exotel.com` for an India account; keep the host assigned to your Exotel account)
- `EXOTEL_CALLER_ID` or `EXOTEL_PHONE_NUMBER` with the assigned Exotel virtual number. If both are set, they must identify the same number.
- `EXOTEL_APP_ID` or `EXOTEL_FLOW_URL` for the App Bazaar voice flow
- `PUBLIC_BASE_URL` set to the HTTPS base URL of this Render backend
- `EXOTEL_WEBHOOK_TOKEN` set to a random secret of at least 32 characters

The backend sends `EXOTEL_WEBHOOK_TOKEN` as a query token on the Exotel `StatusCallback` URL and checks it on webhook requests. Do not share that callback URL publicly. Simulation is allowed only when both `EXOTEL_DEV_MODE=true` and `NODE_ENV=development`; it does not create an Exotel Call SID.

For an existing Supabase database, apply `database/migrations/20261224_add_orphan_processed_at.sql` before deploying. It adds one nullable column and does not delete or reset existing rows. New database installs get the column from `database/schema.sql`.

Campaign `pitch_mode`, `pitch_text`, and `pitch_audio_url` are sent in Exotel's `CustomField` for the configured flow to consume. The repository has no native dynamic TTS/audio playback integration: configure the App Bazaar flow's Play/Voicebot applets to read those fields and speak or play the pitch. Passing the values does not by itself make them audible.

The Call Flow must be published and configured in Exotel, including its Voicebot/Stream applet (if used), and the Exotel account must permit the selected caller ID and outbound destination. The backend uses the configured Exotel API host and the documented Connect endpoint; it does not retry timed-out/ambiguous call submissions.

The default flow callback is acknowledged and reconciled by Call SID, including callbacks arriving before the API response is stored. Exotel's documented extended callback fields (including `CustomField` and `ConversationDuration`) may not be present when `To` is omitted and no callback events are requested. In that case the callback still updates call state when its SID is known, but duration remains zero unless Exotel includes conversation duration; the Call Details API fallback is not implemented.
