import express from 'express';
import { query } from '../db/pool.js';

const router = express.Router();
const INTEREST_FILTERS = {
  yes: "c.interest_status='yes'",
  no: "c.interest_status='no'",
  uncertain: "c.interest_status='uncertain'",
  unclassified: "c.interest_status='unclassified'",
  all: 'TRUE',
};
const OUTCOME_FILTERS = {
  all: 'TRUE',
  answered: "cl.status='completed' AND cl.duration_sec > 0",
  'no-answer': "cl.status='no-answer'",
  failed: "cl.status IN ('failed','busy','canceled')",
  pending_follow_up: 'c.pending_follow_up=TRUE',
};

router.get('/', async (req, res, next) => {
  try {
    const interest = String(req.query.interest || 'all').toLowerCase();
    const outcome = String(req.query.outcome || 'all').toLowerCase();
    const search = String(req.query.search || '').trim();
    const campaignId = req.query.campaign_id === undefined ? null : Number(req.query.campaign_id);

    if (!Object.hasOwn(INTEREST_FILTERS, interest)) {
      return res.status(400).json({ error: 'Invalid interest filter' });
    }
    if (!Object.hasOwn(OUTCOME_FILTERS, outcome)) {
      return res.status(400).json({ error: 'Invalid call outcome filter' });
    }
    if (campaignId !== null && (!Number.isSafeInteger(campaignId) || campaignId < 1)) {
      return res.status(400).json({ error: 'Invalid campaign id' });
    }

    const params = [];
    const where = [`${INTEREST_FILTERS[interest]}`, `${OUTCOME_FILTERS[outcome]}`];
    if (campaignId !== null) {
      params.push(campaignId);
      where.push(`c.campaign_id=$${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      const parameter = `$${params.length}`;
      where.push(`(
        c.name ILIKE ${parameter} OR
        c.phone_e164 ILIKE ${parameter} OR
        COALESCE(cl.transcript,'') ILIKE ${parameter}
      )`);
    }

    const common = `
      FROM contacts c
      JOIN campaigns camp ON camp.id=c.campaign_id
      LEFT JOIN LATERAL (
        SELECT l.*
        FROM call_logs l
        WHERE l.contact_id=c.id
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT 1
      ) cl ON TRUE
      WHERE ${where.join(' AND ')}
    `;
    const [countResult, leadResult] = await Promise.all([
      query(`SELECT COUNT(*)::int AS count ${common}`, params),
      query(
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
                c.updated_at,
                cl.id AS call_log_id,
                cl.provider_call_sid,
                cl.status AS last_call_status,
                (cl.status='completed' AND cl.duration_sec > 0) AS answered,
                cl.dtmf_input,
                cl.duration_sec,
                cl.recording_url,
                cl.transcript,
                cl.classification_reason,
                cl.created_at AS last_call_at
         ${common}
         ORDER BY COALESCE(cl.created_at,c.updated_at) DESC, c.id DESC
         LIMIT 1000`,
        params
      ),
    ]);

    res.json({
      count: countResult.rows[0]?.count || 0,
      leads: leadResult.rows,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
