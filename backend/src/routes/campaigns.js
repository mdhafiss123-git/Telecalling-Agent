import express from 'express';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { normalizeIndianPhone, extractPhoneFields, parseBulkContacts } from '../utils/phone.js';
import {
  createCampaignAudioSignedUrl,
  deleteCampaignAudio,
  MAX_CAMPAIGN_AUDIO_BYTES,
  StorageConfigurationError,
  uploadCampaignAudio,
} from '../services/storage.js';
import {
  getExotelMode,
  isCampaignRunningLocally,
  startCampaignRun,
} from '../services/dialer.js';
import { ExotelConfigurationError } from '../services/exotel.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const pitchUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_CAMPAIGN_AUDIO_BYTES } });

const createCampaignSchema = z.object({
  name: z.string().trim().min(1).max(200),
  pitch_mode: z.enum(['audio', 'audio_url', 'audio_upload', 'tts']),
  pitch_text: z.string().trim().max(5000).optional().nullable(),
  pitch_audio_url: z.string().trim().url().max(2000).optional().nullable(),
  pitch_audio_path: z.string().optional().nullable(),
  max_retries: z.coerce.number().int().min(0).max(5).optional().default(1),
}).superRefine((val, ctx) => {
  if (val.pitch_mode === 'tts' && !val.pitch_text) {
    ctx.addIssue({ code: 'custom', message: 'pitch_text is required when pitch_mode is tts' });
  }
  if (['audio', 'audio_url'].includes(val.pitch_mode) && !val.pitch_audio_url) {
    ctx.addIssue({ code: 'custom', message: 'pitch_audio_url is required when pitch_mode is audio' });
  }
  if (val.pitch_mode === 'audio_upload' && !val.pitch_audio_path) {
    ctx.addIssue({ code: 'custom', message: 'Audio file upload is required' });
  }
});

function handlePitchUpload(req, res, next) {
  pitchUpload.single('pitch_file')(req, res, (error) => {
    if (error) return res.status(400).json({ error: error.message || 'Invalid audio upload' });
    next();
  });
}

function parseRequestBody(req) {
  if (req.is('multipart/form-data') && req.body?.campaign) {
    return JSON.parse(req.body.campaign);
  }
  return req.body;
}

function isPublicHttpsAudioUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '169.254.169.254'
  );
}

function isSupportedPlaybackAudioUrl(value) {
  if (!isPublicHttpsAudioUrl(value)) return false;
  const url = new URL(value);
  return /\.(mp3|wav)$/i.test(url.pathname);
}

router.post('/', handlePitchUpload, async (req, res, next) => {
  let uploadedPath = null;
  try {
    const rawBody = parseRequestBody(req);
    if (rawBody?.pitch_mode === 'audio' && !req.file) rawBody.pitch_mode = 'audio_url';
    if (rawBody?.pitch_mode === 'audio_upload') {
      if (!req.file) return res.status(400).json({ error: 'MP3 or WAV pitch file is required' });
      uploadedPath = (await uploadCampaignAudio(req.file)).objectPath;
      rawBody.pitch_audio_path = uploadedPath;
    }

    const body = createCampaignSchema.parse(rawBody);
    if (['audio', 'audio_url'].includes(body.pitch_mode) && !isSupportedPlaybackAudioUrl(body.pitch_audio_url)) {
      return res.status(400).json({
        error: 'Audio URL must be a public HTTPS MP3 or WAV URL without embedded credentials or a private host',
      });
    }
    const result = await query(
      `INSERT INTO campaigns
         (name, pitch_mode, pitch_text, pitch_audio_url, pitch_audio_path, max_retries)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        body.name,
        body.pitch_mode,
        body.pitch_text || null,
        body.pitch_audio_url || null,
        uploadedPath,
        body.max_retries ?? 1,
      ]
    );
    res.status(201).json({ campaign: result.rows[0] });
  } catch (err) {
    if (uploadedPath) {
      try {
        await deleteCampaignAudio(uploadedPath);
      } catch (cleanupError) {
        console.error('Unable to remove unused uploaded campaign pitch from storage', {
          error: cleanupError.message,
        });
      }
    }
    if (err?.name === 'ZodError' || err instanceof StorageConfigurationError || err.status === 400) {
      return res.status(err instanceof StorageConfigurationError ? 503 : 400).json({
        error: err.message || 'Invalid input',
        ...(err?.issues ? { details: err.issues } : {}),
      });
    }
    next(err);
  }
});

router.get('/:id/contacts', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    const filter = String(req.query.filter || 'total');
    const filters = {
      total: 'TRUE',
      ready: "c.call_status='ready'",
      called: 'c.attempts > 0',
      interested: "c.interest_status='yes'",
      not_interested: "c.interest_status='no'",
      uncertain: "c.interest_status='uncertain'",
    };
    if (!Number.isSafeInteger(campaignId) || campaignId < 1) {
      return res.status(400).json({ error: 'Invalid campaign id' });
    }
    if (!Object.hasOwn(filters, filter)) {
      return res.status(400).json({ error: 'Invalid contacts filter' });
    }
    const campaign = await query('SELECT id FROM campaigns WHERE id=$1', [campaignId]);
    if (!campaign.rows[0]) return res.status(404).json({ error: 'Campaign not found' });

    const countResult = await query(
      `SELECT COUNT(*)::int AS count
       FROM contacts c
       WHERE c.campaign_id=$1 AND ${filters[filter]}`,
      [campaignId]
    );
    const count = countResult.rows[0]?.count || 0;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.min(count, Math.max(0, Number(req.query.offset) || 0));
    const result = await query(
      `SELECT c.id AS contact_id,
              c.campaign_id,
              camp.name AS campaign_name,
              c.name,
              c.phone_e164,
              c.call_status,
              c.interest_status,
              c.interest_source,
              c.pending_follow_up,
              c.attempts,
              c.last_error,
              c.updated_at,
              cl.provider_call_sid,
              cl.status AS last_call_status,
              cl.duration_sec,
              cl.dtmf_input,
              cl.recording_url,
              cl.transcript,
              cl.classification_reason,
              cl.created_at AS call_date
       FROM contacts c
       JOIN campaigns camp ON camp.id=c.campaign_id
       LEFT JOIN LATERAL (
         SELECT l.*
         FROM call_logs l
         WHERE l.contact_id=c.id
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT 1
       ) cl ON TRUE
       WHERE c.campaign_id=$1 AND ${filters[filter]}
       ORDER BY c.updated_at DESC, c.id DESC
       LIMIT $2 OFFSET $3`,
      [campaignId, limit, offset]
    );
    res.json({ count, limit, offset, contacts: result.rows });
  } catch (err) {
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
    let fileDuplicates = 0;

    rows.forEach((row, idx) => {
      const { name, phoneRaw } = extractPhoneFields(row);
      if (!phoneRaw && !name) return;
      const phone = normalizeIndianPhone(phoneRaw);
      if (!phone) {
        errors.push({ row: idx + 2, phone: phoneRaw, reason: 'Invalid phone number (expected Indian +91 format)' });
        return;
      }
      if (seen.has(phone)) {
        fileDuplicates += 1;
        return;
      }
      seen.add(phone);
      normalized.push({ name: name || null, phone_e164: phone });
    });

    let inserted = 0;
    let duplicates = fileDuplicates;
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

router.post('/:id/contacts/bulk', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isSafeInteger(campaignId) || campaignId < 1) {
      return res.status(400).json({ error: 'Invalid campaign id' });
    }
    const parsed = parseBulkContacts(req.body?.numbers);
    if (parsed.lines > 1000) return res.status(413).json({ error: 'Paste no more than 1000 phone numbers at a time' });
    const campaign = await query('SELECT id FROM campaigns WHERE id=$1', [campaignId]);
    if (!campaign.rows[0]) return res.status(404).json({ error: 'Campaign not found' });

    let inserted = 0;
    let existingDuplicates = 0;
    for (const contact of parsed.entries) {
      const result = await query(
        `INSERT INTO contacts (campaign_id, name, phone_e164)
         VALUES ($1,$2,$3)
         ON CONFLICT (campaign_id, phone_e164) DO NOTHING
         RETURNING id`,
        [campaignId, contact.name, contact.phone_e164]
      );
      if (result.rowCount === 1) inserted += 1;
      else existingDuplicates += 1;
    }

    res.status(201).json({
      campaign_id: campaignId,
      valid: parsed.entries.length,
      invalid: parsed.invalid.length,
      duplicates: parsed.duplicates + existingDuplicates,
      inserted,
      errors: parsed.invalid.slice(0, 50),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/pitch-audio', handlePitchUpload, async (req, res, next) => {
  let uploadedPath = null;
  let oldPath = null;
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isSafeInteger(campaignId) || campaignId < 1) {
      return res.status(400).json({ error: 'Invalid campaign id' });
    }
    if (!req.file) return res.status(400).json({ error: 'MP3 or WAV pitch file is required' });
    const campaign = await query('SELECT id, pitch_audio_path FROM campaigns WHERE id=$1', [campaignId]);
    if (!campaign.rows[0]) return res.status(404).json({ error: 'Campaign not found' });
    oldPath = campaign.rows[0].pitch_audio_path;

    uploadedPath = (await uploadCampaignAudio(req.file)).objectPath;
    await query(
      `UPDATE campaigns
       SET pitch_mode='audio_upload',
           pitch_text=NULL,
           pitch_audio_url=NULL,
           pitch_audio_path=$2
       WHERE id=$1`,
      [campaignId, uploadedPath]
    );
    if (oldPath && oldPath !== uploadedPath) {
      try {
        await deleteCampaignAudio(oldPath);
      } catch (cleanupError) {
        console.error('Unable to remove previous campaign pitch from storage', {
          error: cleanupError.message,
        });
      }
    }
    res.status(201).json({ campaign_id: campaignId, uploaded: true });
  } catch (err) {
    if (uploadedPath && oldPath !== uploadedPath) {
      try {
        await deleteCampaignAudio(uploadedPath);
      } catch (cleanupError) {
        console.error('Unable to remove unused uploaded campaign pitch from storage', {
          error: cleanupError.message,
        });
      }
    }
    if (err instanceof StorageConfigurationError) {
      return res.status(503).json({ error: err.message });
    }
    if (err.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

router.post('/:id/start', async (req, res, next) => {
  try {
    const campaignId = Number(req.params.id);
    if (!Number.isFinite(campaignId)) return res.status(400).json({ error: 'Invalid campaign id' });
    if (req.body?.consent_confirmed !== true) {
      return res.status(400).json({ error: 'Confirm that the campaign contacts consented to calls before starting' });
    }
    const campRes = await query('SELECT * FROM campaigns WHERE id=$1', [campaignId]);
    const campaign = campRes.rows[0];
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.status === 'running' || isCampaignRunningLocally(campaignId)) {
      return res.status(409).json({ error: 'Campaign is already running' });
    }

    getExotelMode();
    if (['audio', 'audio_url'].includes(campaign.pitch_mode) && !isSupportedPlaybackAudioUrl(campaign.pitch_audio_url)) {
      return res.status(400).json({
        error: 'Campaign audio must be a public HTTPS MP3 or WAV URL without embedded credentials or a private host',
      });
    }
    if (campaign.pitch_mode === 'audio_upload') {
      if (!campaign.pitch_audio_path) {
        return res.status(400).json({ error: 'Campaign audio file is missing; upload a valid MP3 or WAV pitch' });
      }
      await createCampaignAudioSignedUrl(campaign.pitch_audio_path, 60 * 60);
    }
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
    if (err instanceof StorageConfigurationError) {
      return res.status(503).json({ error: err.message });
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
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE call_status='ready')::int AS ready,
              COUNT(*) FILTER (WHERE attempts > 0)::int AS called,
              COUNT(*) FILTER (WHERE interest_status='yes')::int AS interested,
              COUNT(*) FILTER (WHERE interest_status='no')::int AS not_interested,
              COUNT(*) FILTER (WHERE interest_status='uncertain')::int AS uncertain,
              COUNT(*) FILTER (WHERE interest_status='unclassified')::int AS unclassified,
              COUNT(*) FILTER (WHERE pending_follow_up=TRUE)::int AS pending_follow_up,
              COUNT(*) FILTER (WHERE latest.status='completed' AND latest.duration_sec > 0)::int AS answered,
              COUNT(*) FILTER (WHERE latest.status='no-answer')::int AS no_answer,
              COUNT(*) FILTER (WHERE latest.status IN ('failed','busy','canceled'))::int AS call_failed
       FROM contacts c
       LEFT JOIN LATERAL (
         SELECT l.status,l.duration_sec
         FROM call_logs l
         WHERE l.contact_id=c.id
         ORDER BY l.created_at DESC,l.id DESC
         LIMIT 1
       ) latest ON TRUE
       WHERE c.campaign_id=$1`,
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
