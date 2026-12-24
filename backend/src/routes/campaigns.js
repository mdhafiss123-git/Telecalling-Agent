import express from 'express';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { normalizeIndianPhone, extractPhoneFields } from '../utils/phone.js';
import {
  getExotelMode,
  isCampaignRunningLocally,
  startCampaignRun,
} from '../services/dialer.js';
import { ExotelConfigurationError } from '../services/exotel.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const createCampaignSchema = z.object({
  name: z.string().trim().min(1).max(200),
  pitch_mode: z.enum(['audio', 'tts']),
  pitch_text: z.string().trim().max(5000).optional().nullable(),
  pitch_audio_url: z.string().trim().url().max(2000).optional().nullable(),
  max_retries: z.coerce.number().int().min(0).max(5).optional().default(1),
}).superRefine((val, ctx) => {
  if (val.pitch_mode === 'tts' && !val.pitch_text) {
    ctx.addIssue({ code: 'custom', message: 'pitch_text is required when pitch_mode is tts' });
  }
  if (val.pitch_mode === 'audio' && !val.pitch_audio_url) {
    ctx.addIssue({ code: 'custom', message: 'pitch_audio_url is required when pitch_mode is audio' });
  }
});

router.post('/', async (req, res, next) => {
  try {
    const body = createCampaignSchema.parse(req.body);
    const result = await query(
      'INSERT INTO campaigns (name, pitch_mode, pitch_text, pitch_audio_url, max_retries) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [body.name, body.pitch_mode, body.pitch_text || null, body.pitch_audio_url || null, body.max_retries ?? 1]
    );
    res.status(201).json({ campaign: result.rows[0] });
  } catch (err) {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Invalid input', details: err.issues });
    next(err);
  }
});

function parseUpload(buffer, originalName, mimetype) {
  const name = (originalName || '').toLowerCase();
  const isCsv = name.endsWith('.csv') || mimetype === 'text/csv';
  const isXlsx = name.endsWith('.xlsx') || (mimetype || '').includes('spreadsheet') || (mimetype || '').includes('excel');
  if (!isCsv && !isXlsx) {
    const err = new Error('Only .csv and .xlsx files are supported');
    err.status = 400;
    throw err;
  }
  if (isCsv) return parseCsv(buffer.toString('utf8'), { columns: true, skip_empty_lines: true, trim: true });
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  return XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
}

router.post('/:id/contacts/upload', upload.single('file'), async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    if (!req.file) return res.status(400).json({ error: 'file is required (.csv or .xlsx)' });
    const camp = await query('SELECT id FROM campaigns WHERE id=$1', [campaignId]);
    if (!camp.rows[0]) return res.status(404).json({ error: 'Campaign not found' });

    const rows = parseUpload(req.file.buffer, req.file.originalname, req.file.mimetype);
    const normalized = [];
    const errors = [];
    const seen = new Set();

    rows.forEach((row, idx) => {
      const { name, phoneRaw } = extractPhoneFields(row);
      if (!phoneRaw && !name) return;
      const phone = normalizeIndianPhone(phoneRaw);
      if (!phone) {
        errors.push({ row: idx + 2, phone: phoneRaw, reason: 'Invalid phone number (expected Indian +91 format)' });
        return;
      }
      if (seen.has(phone)) return;
      seen.add(phone);
      normalized.push({ name: name || null, phone_e164: phone });
    });

    let inserted = 0;
    let duplicates = 0;
    for (const c of normalized) {
      const r = await query(
        'INSERT INTO contacts (campaign_id, name, phone_e164) VALUES ($1,$2,$3) ON CONFLICT (campaign_id, phone_e164) DO NOTHING RETURNING id',
        [campaignId, c.name, c.phone_e164]
      );
      if (r.rowCount === 1) inserted += 1;
      else duplicates += 1;
    }

    res.json({
      campaign_id: campaignId,
      total_rows: rows.length,
      accepted: normalized.length,
      inserted,
      duplicates,
      invalid: errors.length,
      errors: errors.slice(0, 50),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/contacts', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    const name = req.body?.name ? String(req.body.name).trim() : null;
    const phone = normalizeIndianPhone(req.body?.phone ?? req.body?.phone_e164);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    if (!phone) return res.status(400).json({ error: 'Valid Indian phone number required' });
    const camp = await query('SELECT id FROM campaigns WHERE id=$1', [campaignId]);
    if (!camp.rows[0]) return res.status(404).json({ error: 'Campaign not found' });
    const r = await query(
      'INSERT INTO contacts (campaign_id, name, phone_e164) VALUES ($1,$2,$3) ON CONFLICT (campaign_id, phone_e164) DO NOTHING RETURNING *',
      [campaignId, name, phone]
    );
    if (r.rowCount === 0) return res.status(200).json({ inserted: false, reason: 'Duplicate contact' });
    res.status(201).json({ inserted: true, contact: r.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/start', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    const campRes = await query('SELECT * FROM campaigns WHERE id=$1', [campaignId]);
    const campaign = campRes.rows[0];
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.status === 'running' || isCampaignRunningLocally(campaignId)) {
      return res.status(409).json({ error: 'Campaign is already running' });
    }

    getExotelMode();
    const maxRetries = Number(campaign.max_retries ?? 1);
    await query(
      `UPDATE contacts
       SET call_status='failed',
           last_error=COALESCE(last_error, 'Maximum call attempts exhausted'),
           updated_at=NOW()
       WHERE campaign_id=$1 AND call_status='ready' AND attempts > $2`,
      [campaignId, maxRetries]
    );

    const counts = await query(
      `SELECT COUNT(*) FILTER (
         WHERE call_status='ready' AND attempts <= $2
       )::int AS ready
       FROM contacts WHERE campaign_id=$1`,
      [campaignId, maxRetries]
    );
    const ready = counts.rows[0]?.ready || 0;
    if (ready === 0) return res.status(400).json({ error: 'No ready contacts to dial. Upload contacts first.' });

    const statusUpdate = await query(
      "UPDATE campaigns SET status='running' WHERE id=$1 AND status <> 'running' RETURNING id",
      [campaignId]
    );
    if (!statusUpdate.rows[0]) {
      return res.status(409).json({ error: 'Campaign is already running' });
    }

    const run = await startCampaignRun(campaignId, { concurrency: Number(req.body?.concurrency) || 2 });
    if (!run.started) {
      await query(
        "UPDATE campaigns SET status='paused' WHERE id=$1 AND status='running'",
        [campaignId]
      );
      return res.status(409).json({ error: run.reason || 'Campaign runner could not start' });
    }

    res.status(202).json({
      campaign_id: campaignId,
      status: 'running',
      queued_ready_contacts: ready,
      runner: run,
      message: 'Campaign accepted. Call attempts are being submitted; provider outcomes are pending.',
    });
  } catch (err) {
    if (err instanceof ExotelConfigurationError) {
      return res.status(503).json({
        error: 'Exotel configuration is invalid',
        details: err.errors,
      });
    }
    next(err);
  }
});

router.get('/:id/summary', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    const camp = await query('SELECT id, name, status, max_retries, created_at FROM campaigns WHERE id=$1', [campaignId]);
    if (!camp.rows[0]) return res.status(404).json({ error: 'Campaign not found' });
    const r = await query(
      "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE call_status='ready')::int AS ready, COUNT(*) FILTER (WHERE call_status IN ('completed','failed') OR attempts > 0)::int AS called, COUNT(*) FILTER (WHERE interest_status='yes')::int AS interested, COUNT(*) FILTER (WHERE interest_status='no')::int AS not_interested, COUNT(*) FILTER (WHERE interest_status='uncertain')::int AS uncertain FROM contacts WHERE campaign_id=$1",
      [campaignId]
    );
    res.json({ campaign: { ...camp.rows[0], running_locally: isCampaignRunningLocally(campaignId) }, summary: r.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/runs', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    const camp = await query('SELECT id, name, status, created_at FROM campaigns WHERE id=$1', [campaignId]);
    if (!camp.rows[0]) return res.status(404).json({ error: 'Campaign not found' });
    const stats = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE call_status='completed')::int AS completed,
              COUNT(*) FILTER (WHERE call_status='failed')::int AS failed,
              COUNT(*) FILTER (WHERE call_status='dialing')::int AS dialing,
              COUNT(*) FILTER (WHERE call_status='ready')::int AS ready,
              (SELECT COUNT(*)::int
               FROM call_logs l JOIN contacts c ON c.id=l.contact_id
               WHERE c.campaign_id=$1
                 AND l.status IN ('initiated','queued','ringing','answered','in-progress')) AS initiated,
              MAX(updated_at) AS last_activity_at
       FROM contacts WHERE campaign_id=$1`,
      [campaignId]
    );
    const s = stats.rows[0];
    const total = s.total || 0;
    const done = (s.completed || 0) + (s.failed || 0);
    const completion_ratio = total === 0 ? 0 : Number((done / total).toFixed(4));
    res.json({
      campaign: camp.rows[0],
      runs: [
        {
          run_id: `campaign-${campaignId}-current`,
          status: camp.rows[0].status,
          started_at: camp.rows[0].created_at,
          last_activity_at: s.last_activity_at,
          total_contacts: total,
          completed: s.completed || 0,
          failed: s.failed || 0,
          initiated: s.initiated || 0,
          dialing: s.dialing || 0,
          queued: s.ready || 0,
          ready: s.ready || 0,
          completion_ratio,
        },
      ],
    });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (_req, res, next) => {
  try {
    const r = await query('SELECT * FROM campaigns ORDER BY created_at DESC LIMIT 50');
    res.json({ campaigns: r.rows });
  } catch (err) {
    next(err);
  }
});

export default router;
