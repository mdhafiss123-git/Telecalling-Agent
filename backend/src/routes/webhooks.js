import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { classifyIntent, mapIntentToInterest } from '../services/classifier.js';
import {
  processDtmfInput,
  processStatusUpdate,
} from '../services/webhook-status.js';
import { requireDashboardToken } from '../middleware/dashboard-auth.js';

const router = express.Router();
const parseMultipartWebhook = multer({
  storage: multer.memoryStorage(),
  limits: { fieldSize: 64 * 1024, fields: 20 },
}).none();

function suppliedWebhookToken(req) {
  const authorization = String(req.get('authorization') || '');
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  return String(req.query.token || req.get('x-webhook-token') || bearer || '');
}

function requireWebhookToken(req, res, next) {
  const expected = String(process.env.EXOTEL_WEBHOOK_TOKEN || '');
  const supplied = suppliedWebhookToken(req);
  if (expected.length < 32) {
    return res.status(503).json({ error: 'Webhook authentication is not configured' });
  }

  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  if (
    expectedBuffer.length !== suppliedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) {
    return res.status(401).json({ error: 'Unauthorized webhook request' });
  }
  next();
}

const statusSchema = z.object({
  provider_call_sid: z.string().trim().min(1),
  status: z.string().trim().optional().default('unknown'),
  duration_sec: z.coerce.number().finite().min(0).optional().default(0),
  recording_url: z.string().trim().url().max(2000).optional().nullable(),
  contact_id: z.coerce.number().int().positive().optional().nullable(),
  attempt_number: z.coerce.number().int().positive().optional().nullable(),
  error: z.string().max(1000).optional().nullable(),
});

router.post('/telephony/status', requireWebhookToken, async (req, res, next) => {
  try {
    const body = statusSchema.parse(req.body ?? {});
    const result = await processStatusUpdate({
      providerCallSid: body.provider_call_sid,
      status: body.status,
      durationSec: body.duration_sec,
      recordingUrl: body.recording_url,
      contactId: body.contact_id,
      attemptNumber: body.attempt_number,
      error: body.error,
      payload: req.body ?? {},
    });
    res.status(result.orphaned ? 202 : 200).json({ ok: true, ...result });
  } catch (err) {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Invalid payload', details: err.issues });
    next(err);
  }
});

const transcriptSchema = z.object({
  provider_call_sid: z.string().trim().min(1),
  transcript: z.string().max(50000).optional().default(''),
  duration_sec: z.coerce.number().finite().min(0).optional().default(0),
  recording_url: z.string().trim().url().max(2000).optional().nullable(),
  contact_id: z.coerce.number().int().positive().optional().nullable(),
});

router.post('/telephony/transcript', requireWebhookToken, async (req, res, next) => {
  try {
    const body = transcriptSchema.parse(req.body ?? {});
    const sid = body.provider_call_sid;
    let logRes = await query(
      'SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
      [sid]
    );

    if (logRes.rowCount === 0) {
      if (!body.contact_id) {
        await query(
          'INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)',
          [sid, 'transcript', req.body ?? {}]
        );
        return res.status(202).json({ ok: true, orphaned: true });
      }

      const contact = await query('SELECT id FROM contacts WHERE id=$1', [body.contact_id]);
      if (!contact.rows[0]) {
        await query(
          'INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)',
          [sid, 'transcript', req.body ?? {}]
        );
        return res.status(202).json({ ok: true, orphaned: true });
      }

      await query(
        `INSERT INTO call_logs
           (contact_id, provider_call_sid, status, duration_sec, recording_url, transcript)
         VALUES ($1,$2,'unknown',$3,$4,$5)
         ON CONFLICT (provider_call_sid) DO NOTHING`,
        [body.contact_id, sid, body.duration_sec, body.recording_url ?? null, body.transcript]
      );
      logRes = await query(
        'SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
        [sid]
      );
    }

    const contactId = logRes.rows[0]?.contact_id;
    if (!contactId) {
      await query(
        'INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)',
        [sid, 'transcript', req.body ?? {}]
      );
      return res.status(202).json({ ok: true, orphaned: true });
    }

    const classification = await classifyIntent({
      transcript: body.transcript,
      durationSec: body.duration_sec,
    });
    const interestStatus = mapIntentToInterest(classification.intent);

    await query(
      `UPDATE call_logs
       SET transcript=$2,
           duration_sec=GREATEST(duration_sec, $3::int),
           recording_url=COALESCE($4, recording_url)
       WHERE provider_call_sid=$1`,
      [sid, body.transcript, Math.floor(body.duration_sec), body.recording_url ?? null]
    );

    await query(
      `UPDATE contacts c
       SET interest_status=CASE
             WHEN interest_source='dtmf' THEN interest_status
             ELSE $2
           END,
           interest_source=CASE
             WHEN interest_source='dtmf' THEN interest_source
             ELSE 'transcript'
           END,
           call_status=CASE
             WHEN c.call_status='dialing' AND EXISTS (
               SELECT 1 FROM call_logs l
               WHERE l.provider_call_sid=$3 AND l.contact_id=c.id AND l.status='completed'
             ) THEN 'completed'
             ELSE c.call_status
           END,
           updated_at=NOW()
       WHERE c.id=$1`,
      [contactId, interestStatus, sid]
    );

    res.json({
      ok: true,
      orphaned: false,
      contact_id: contactId,
      provider_call_sid: sid,
      classification: {
        intent: classification.intent,
        interest_status: interestStatus,
        reason: classification.reason,
        skipped: Boolean(classification.skipped),
        source: classification.source || 'fallback',
      },
    });
  } catch (err) {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Invalid payload', details: err.issues });
    next(err);
  }
});

function parseCustomField(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function dtmfActionUrl(attempt) {
  const baseUrl = String(process.env.PUBLIC_BASE_URL || '').trim();
  const token = String(process.env.EXOTEL_WEBHOOK_TOKEN || '').trim();
  if (!baseUrl || token.length < 32) {
    throw new Error('Public URL and webhook token are required for Exotel DTMF actions');
  }
  const url = new URL('/api/webhooks/exotel/dtmf', baseUrl);
  url.searchParams.set('token', token);
  url.searchParams.set('attempt', String(attempt));
  return url.toString();
}

function dtmfResponseXml({ digits, attempt }) {
  if (digits === '1') {
    return '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Thank you. We will follow up with you personally.</Say><Hangup/></Response>';
  }
  if (digits === '2') {
    return '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Okay, thank you.</Say><Hangup/></Response>';
  }
  if (attempt < 2) {
    const action = escapeXml(dtmfActionUrl(2));
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" timeout="5" action="${action}"><Say>We did not receive a valid response. Press 1 if interested, or press 2 if not interested.</Say></Gather><Say>We could not record a response. Thank you.</Say><Hangup/></Response>`;
  }
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Say>We could not record a response. Thank you.</Say><Hangup/></Response>';
}

function getConversationDuration(call) {
  const candidates = [
    call.ConversationDuration,
    call.conversation_duration,
    call.ConversationDurationSeconds,
    call.conversation_duration_sec,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      const duration = Number(candidate);
      if (Number.isFinite(duration) && duration >= 0) return Math.floor(duration);
    }
  }

  const legDurations = Array.isArray(call.Legs)
    ? call.Legs.map((leg) => Number(leg?.OnCallDuration)).filter((n) => Number.isFinite(n) && n >= 0)
    : [];
  if (legDurations.length) return Math.floor(Math.max(...legDurations));

  const fallback = Number(call.Duration ?? call.duration_sec ?? 0);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.floor(fallback) : 0;
}

router.post('/exotel/status', requireWebhookToken, parseMultipartWebhook, async (req, res, next) => {
  try {
    const payload = { ...(req.query || {}), ...(req.body || {}) };
    const call = payload.Call || payload.call || payload;
    const customField = parseCustomField(call.CustomField ?? payload.CustomField);
    const sid = String(call.CallSid || call.Sid || call.provider_call_sid || '').trim();
    if (!sid) return res.status(400).json({ error: 'Missing CallSid in Exotel callback' });

    const contactId = customField.contact_id ?? call.contact_id ?? payload.contact_id ?? null;
    const attemptNumber = customField.attempt_number ?? call.attempt_number ?? payload.attempt_number ?? null;
    const result = await processStatusUpdate({
      providerCallSid: sid,
      status: call.Status ?? call.CallStatus ?? call.status,
      durationSec: getConversationDuration(call),
      recordingUrl: call.RecordingUrl ?? call.recording_url ?? null,
      contactId,
      attemptNumber,
      error: call.Error ?? call.ErrorMessage ?? call.DetailedStatus ?? call.Reason ?? null,
      payload: req.body ?? {},
    });

    res.status(result.orphaned ? 202 : 200).json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

router.post('/exotel/dtmf', requireWebhookToken, parseMultipartWebhook, async (req, res, next) => {
  try {
    const payload = { ...(req.query || {}), ...(req.body || {}) };
    const storedPayload = { ...payload };
    delete storedPayload.token;
    delete storedPayload.attempt;
    const call = payload.Call || payload.call || payload;
    const sid = String(call.CallSid || call.Sid || call.provider_call_sid || '').trim();
    if (!sid) return res.status(400).json({ error: 'Missing CallSid in Exotel DTMF callback' });

    const customField = parseCustomField(call.CustomField ?? payload.CustomField);
    const digitsValue = call.DigitsPressed ?? call.Digits ?? call.digits ?? payload.DigitsPressed ?? payload.Digits ?? payload.digits;
    const digits = digitsValue === undefined || digitsValue === null ? '' : String(digitsValue).trim();
    const attemptValue = Number(payload.attempt ?? payload.AttemptNumber ?? customField.attempt_number ?? 1);
    const attempt = Number.isInteger(attemptValue) && attemptValue > 0 ? attemptValue : 1;
    const finalResponse = digits === '1' || digits === '2' || attempt >= 2;
    const result = await processDtmfInput({
      providerCallSid: sid,
      digits,
      contactId: customField.contact_id ?? call.contact_id ?? payload.contact_id ?? null,
      attemptNumber: customField.attempt_number ?? attempt,
      finalResponse,
      payload: storedPayload,
    });

    if (result.orphaned) {
      return res.status(202).type('application/xml').send(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say>We could not record your response. Thank you.</Say><Hangup/></Response>'
      );
    }
    res.type('application/xml').status(200).send(dtmfResponseXml({ digits, attempt }));
  } catch (err) {
    next(err);
  }
});

router.get('/orphans', requireDashboardToken, async (req, res, next) => {
  try {
    const parsedLimit = Number(req.query.limit);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(1, parsedLimit), 500) : 100;
    const r = await query(
      'SELECT id, provider_call_sid, event_type, payload, received_at FROM orphan_webhooks WHERE processed_at IS NULL ORDER BY received_at DESC, id DESC LIMIT $1',
      [limit]
    );
    res.json({ count: r.rows.length, orphans: r.rows });
  } catch (err) {
    next(err);
  }
});

export default router;
