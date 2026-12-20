import express from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { classifyIntent, mapIntentToInterest } from '../services/classifier.js';

const router = express.Router();

const statusSchema = z.object({
  provider_call_sid: z.string().trim().min(1),
  status: z.string().trim().min(1).optional().default('unknown'),
  duration_sec: z.coerce.number().int().min(0).optional().default(0),
  recording_url: z.string().trim().url().optional().nullable(),
  contact_id: z.coerce.number().int().optional().nullable(),
  error: z.string().optional().nullable(),
});

router.post('/telephony/status', async (req, res, next) => {
  try {
    const body = statusSchema.parse(req.body ?? {});
    const sid = body.provider_call_sid;

    const existing = await query('SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1', [sid]);
    if (existing.rowCount === 0) {
      if (body.contact_id) {
        await query(
          `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec, recording_url)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (provider_call_sid) DO UPDATE
           SET status=EXCLUDED.status,
               duration_sec=EXCLUDED.duration_sec,
               recording_url=COALESCE(EXCLUDED.recording_url, call_logs.recording_url)`,
          [body.contact_id, sid, body.status, body.duration_sec ?? 0, body.recording_url ?? null]
        );
      } else {
        await query(
          'INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)',
          [sid, 'status', req.body ?? {}]
        );
        return res.status(202).json({ ok: true, orphaned: true, reason: 'No matching call_log/contact for provider_call_sid' });
      }
    } else {
      await query(
        `UPDATE call_logs
         SET status=$2,
             duration_sec=GREATEST(duration_sec, $3::int),
             recording_url=COALESCE($4, recording_url)
         WHERE provider_call_sid=$1`,
        [sid, body.status, body.duration_sec ?? 0, body.recording_url ?? null]
      );
    }

    const statusLower = String(body.status).toLowerCase();
    const contactRes = await query('SELECT contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1', [sid]);
    const contactId = contactRes.rows[0]?.contact_id;
    if (contactId) {
      let callStatus = null;
      if (['completed', 'complete', 'answered', 'hangup', 'no-answer', 'busy', 'failed'].some((s) => statusLower.includes(s))) {
        callStatus = (statusLower.includes('busy') || statusLower === 'failed' || statusLower.includes('no-answer')) ? 'failed' : 'completed';
      } else if (['in-progress', 'ringing', 'dialing', 'queued', 'initiated'].some((s) => statusLower.includes(s))) {
        callStatus = 'dialing';
      }
      if (callStatus) {
        await query(
          'UPDATE contacts SET call_status=$2, updated_at=NOW(), last_error=COALESCE($3, last_error) WHERE id=$1',
          [contactId, callStatus, body.error ?? null]
        );
      }
    }

    res.json({ ok: true, orphaned: false });
  } catch (err) {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Invalid payload', details: err.issues });
    next(err);
  }
});

const transcriptSchema = z.object({
  provider_call_sid: z.string().trim().min(1),
  transcript: z.string().optional().default(''),
  duration_sec: z.coerce.number().int().min(0).optional().default(0),
  recording_url: z.string().trim().url().optional().nullable(),
  contact_id: z.coerce.number().int().optional().nullable(),
});

router.post('/telephony/transcript', async (req, res, next) => {
  try {
    const body = transcriptSchema.parse(req.body ?? {});
    const sid = body.provider_call_sid;

    let logRes = await query('SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1', [sid]);
    if (logRes.rowCount === 0) {
      if (body.contact_id) {
        await query(
          `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec, recording_url, transcript)
           VALUES ($1,$2,'completed',$3,$4,$5)
           ON CONFLICT (provider_call_sid) DO NOTHING`,
          [body.contact_id, sid, body.duration_sec ?? 0, body.recording_url ?? null, body.transcript ?? '']
        );
        logRes = await query('SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1', [sid]);
      } else {
        await query('INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)', [sid, 'transcript', req.body ?? {}]);
        return res.status(202).json({ ok: true, orphaned: true, reason: 'No matching call_log/contact for provider_call_sid' });
      }
    }

    const contactId = logRes.rows[0]?.contact_id;
    if (!contactId) {
      await query('INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3)', [sid, 'transcript', req.body ?? {}]);
      return res.status(202).json({ ok: true, orphaned: true, reason: 'Call log missing contact_id' });
    }

    const classification = await classifyIntent({ transcript: body.transcript, durationSec: body.duration_sec });
    const interestStatus = mapIntentToInterest(classification.intent);

    await query(
      `UPDATE call_logs
       SET transcript=$2,
           duration_sec=GREATEST(duration_sec, $3::int),
           recording_url=COALESCE($4, recording_url),
           classification_reason=$5,
           status=COALESCE(status, 'completed')
       WHERE provider_call_sid=$1`,
      [sid, body.transcript ?? '', body.duration_sec ?? 0, body.recording_url ?? null, classification.reason]
    );

    await query(
      `UPDATE contacts
       SET interest_status=$2,
           call_status=CASE WHEN call_status='dialing' THEN 'completed' ELSE call_status END,
           updated_at=NOW()
       WHERE id=$1`,
      [contactId, interestStatus]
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
        skipped: !!classification.skipped,
        source: classification.source || 'fallback',
      },
    });
  } catch (err) {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Invalid payload', details: err.issues });
    next(err);
  }
});

router.all('/exotel/status', async (req, res, next) => {
  try {
    const src = { ...(req.query || {}), ...(req.body || {}) };
    const sid = String(src.CallSid || src.Sid || src.provider_call_sid || '').trim();
    if (!sid) {
      return res.status(400).json({ error: 'Missing CallSid in Exotel callback' });
    }

    let contactId = src.contact_id ? Number(src.contact_id) : null;
    if (!contactId && src.CustomField) {
      try {
        const parsed = typeof src.CustomField === 'string' ? JSON.parse(src.CustomField) : src.CustomField;
        if (parsed?.contact_id) contactId = Number(parsed.contact_id);
      } catch {
        // ignore malformed CustomField
      }
    }

    const durationSec = Number(src.ConversationDuration ?? src.Duration ?? src.duration_sec ?? 0) || 0;
    const recordingUrl = src.RecordingUrl || src.recording_url || null;
    const status = String(src.Status || src.CallStatus || src.status || 'completed').toLowerCase();

    req.body = {
      provider_call_sid: sid,
      status,
      duration_sec: Math.max(0, Math.round(durationSec)),
      recording_url: recordingUrl,
      contact_id: Number.isFinite(contactId) ? contactId : null,
      error: src.Error || src.error || null,
    };

    req.url = '/telephony/status';
    req.method = 'POST';
    return router.handle(req, res, next);
  } catch (err) {
    next(err);
  }
});

router.get('/orphans', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const r = await query(
      'SELECT id, provider_call_sid, event_type, payload, received_at FROM orphan_webhooks ORDER BY received_at DESC, id DESC LIMIT $1',
      [limit]
    );
    res.json({ count: r.rows.length, orphans: r.rows });
  } catch (err) {
    next(err);
  }
});

export default router;
