import express from 'express';
import { query } from '../db/pool.js';

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const interest = String(req.query.interest || 'all').toLowerCase();
    const search = String(req.query.search || '').trim();
    const campaignId = req.query.campaign_id ? Number(req.query.campaign_id) : null;

    const allowed = new Set(['yes', 'no', 'uncertain', 'all']);
    if (!allowed.has(interest)) {
      return res.status(400).json({ error: 'interest must be one of yes|no|uncertain|all' });
    }

    const params = [];
    const where = [];

    if (interest === 'all') {
      where.push("c.interest_status IN ('yes','no','uncertain')");
    } else {
      params.push(interest);
      where.push(`c.interest_status = $${params.length}`);
    }

    if (campaignId && Number.isFinite(campaignId)) {
      params.push(campaignId);
      where.push(`c.campaign_id = $${params.length}`);
    }

    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      where.push(`(c.name ILIKE ${p} OR c.phone_e164 ILIKE ${p} OR COALESCE(cl.transcript,'') ILIKE ${p})`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `
      SELECT
        c.id AS contact_id,
        c.campaign_id,
        camp.name AS campaign_name,
        c.name,
        c.phone_e164,
        c.call_status,
        c.interest_status,
        c.attempts,
        c.updated_at,
        cl.id AS call_log_id,
        cl.provider_call_sid,
        cl.status AS last_call_status,
        cl.duration_sec,
        cl.recording_url,
        cl.transcript,
        cl.classification_reason,
        cl.created_at AS last_call_at
      FROM contacts c
      JOIN campaigns camp ON camp.id = c.campaign_id
      LEFT JOIN LATERAL (
        SELECT * FROM call_logs l
        WHERE l.contact_id = c.id
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT 1
      ) cl ON true
      ${whereSql}
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT 500
    `;

    const r = await query(sql, params);
    res.json({ count: r.rows.length, leads: r.rows });
  } catch (err) {
    next(err);
  }
});

export default router;
