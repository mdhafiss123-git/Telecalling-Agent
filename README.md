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
- External providers (Exotel/Sarvam/LLM) are **stubbed/fallback-safe** when keys are missing.
- Contact upload accepts .csv or .xlsx with Name and Phone columns.
- Start endpoint queues ready contacts with a simple in-process concurrency cap and respects max_retries.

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
- Integrate real Exotel call placement and audio streaming.
- Integrate Sarvam STT/TTS and recording storage.
- Add auth, multi-tenant white-label config, and retention jobs.
