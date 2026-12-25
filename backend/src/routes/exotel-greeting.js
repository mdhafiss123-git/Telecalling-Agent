import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import {
  createCampaignAudioSignedUrl,
  MAX_CAMPAIGN_AUDIO_BYTES,
  uploadCampaignAudio,
} from '../services/storage.js';
import { isSupportedPlaybackAudioUrl } from '../utils/audio.js';

const router = express.Router();
const customFieldSchema = z.object({
  contact_id: z.number().int().positive().safe(),
  campaign_id: z.number().int().positive().safe(),
});

function suppliedWebhookToken(req) {
  const authorization = String(req.get('authorization') || '');
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  return String(req.query.token || req.get('x-webhook-token') || bearer || '');
}

function isAuthorized(req) {
  const expected = String(process.env.EXOTEL_WEBHOOK_TOKEN || '');
  const supplied = suppliedWebhookToken(req);
  if (expected.length < 32 || /[\r\n]/.test(expected)) return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function parseCustomField(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    const result = customFieldSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function greetingText(campaign) {
  if (campaign.pitch_mode === 'tts') {
    const fallbackUrl = String(process.env.EXOTEL_TTS_FALLBACK_URL || '').trim();
    return fallbackUrl ? generatedAudioUrl(campaign, fallbackUrl) : campaign.pitch_text;
  }
  if (campaign.pitch_mode === 'audio_url' || campaign.pitch_mode === 'audio') {
    if (!isSupportedPlaybackAudioUrl(campaign.pitch_audio_url)) {
      throw new Error('Campaign audio URL is not a valid public HTTPS MP3/WAV URL');
    }
    return campaign.pitch_audio_url;
  }
  if (campaign.pitch_mode === 'audio_upload') {
    if (!campaign.pitch_audio_path) throw new Error('Campaign uploaded audio is missing');
    return createCampaignAudioSignedUrl(campaign.pitch_audio_path, 15 * 60);
  }
  throw new Error('Campaign pitch mode is unsupported');
}

const generatedAudioCache = new Map();
async function generatedAudioUrl(campaign, endpoint) {
  let endpointUrl;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    throw new Error('EXOTEL_TTS_FALLBACK_URL must be a valid HTTPS URL');
  }
  if (endpointUrl.protocol !== 'https:' || endpointUrl.username || endpointUrl.password) {
    throw new Error('EXOTEL_TTS_FALLBACK_URL must use HTTPS without embedded credentials');
  }

  const cacheKey = crypto.createHash('sha256')
    .update(`${campaign.id}\0${campaign.pitch_text}`)
    .digest('hex');
  const cached = generatedAudioCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return createCampaignAudioSignedUrl(cached.path, 15 * 60);
  if (cached) generatedAudioCache.delete(cacheKey);

  const headers = { 'Content-Type': 'application/json', Accept: 'audio/wav, audio/mpeg' };
  const token = String(process.env.EXOTEL_TTS_FALLBACK_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text: campaign.pitch_text,
      format: 'wav',
      sample_rate_hz: 8000,
      channels: 1,
      bit_depth: 16,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`External TTS fallback failed (${response.status})`);
  }

  const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3'].includes(contentType)) {
    throw new Error('External TTS fallback must return MP3 or WAV audio');
  }
  const chunks = [];
  let audioSize = 0;
  for await (const chunk of response.body) {
    audioSize += chunk.length;
    if (audioSize > MAX_CAMPAIGN_AUDIO_BYTES) {
      throw new Error('External TTS fallback audio exceeds the 5 MB limit');
    }
    chunks.push(Buffer.from(chunk));
  }
  const audioBuffer = Buffer.concat(chunks, audioSize);
  const uploaded = await uploadCampaignAudio({
    buffer: audioBuffer,
    size: audioBuffer.length,
    mimetype: contentType,
  });
  generatedAudioCache.set(cacheKey, {
    path: uploaded.objectPath,
    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
  });
  if (generatedAudioCache.size > 100) {
    const oldest = generatedAudioCache.keys().next().value;
    generatedAudioCache.delete(oldest);
  }
  return createCampaignAudioSignedUrl(uploaded.objectPath, 15 * 60);
}

async function resolveCampaign(callSid, customField) {
  if (callSid) {
    const found = await query(
      `SELECT c.id AS contact_id, c.campaign_id, camp.pitch_mode, camp.pitch_text,
              camp.pitch_audio_url, camp.pitch_audio_path
       FROM call_logs l
       JOIN contacts c ON c.id=l.contact_id
       JOIN campaigns camp ON camp.id=c.campaign_id
       WHERE l.provider_call_sid=$1
       LIMIT 1`,
      [callSid]
    );
    if (found.rows[0]) {
      const campaign = found.rows[0];
      if (customField && (
        customField.contact_id !== Number(campaign.contact_id) ||
        customField.campaign_id !== Number(campaign.campaign_id)
      )) return null;
      return campaign;
    }
  }

  if (!customField) return null;
  const found = await query(
    `SELECT c.id AS contact_id, c.campaign_id, camp.pitch_mode, camp.pitch_text,
            camp.pitch_audio_url, camp.pitch_audio_path
     FROM contacts c
     JOIN campaigns camp ON camp.id=c.campaign_id
     WHERE c.id=$1 AND c.campaign_id=$2
     LIMIT 1`,
    [customField.contact_id, customField.campaign_id]
  );
  return found.rows[0] || null;
}

function sendText(res, status, value, headOnly = false) {
  const body = String(value ?? '');
  res.status(status);
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(headOnly ? undefined : body);
}

router.route('/greeting').get(handleGreeting).head(handleGreeting);

async function handleGreeting(req, res) {
  try {
    const secret = String(process.env.EXOTEL_WEBHOOK_TOKEN || '');
    if (!isAuthorized(req)) {
      return sendText(res, secret.length >= 32 ? 401 : 503,
        secret.length >= 32 ? 'Unauthorized' : 'Greeting authentication is not configured',
        req.method === 'HEAD');
    }

    const customField = parseCustomField(req.query.CustomField);
    const callSid = String(req.query.CallSid || '').trim().slice(0, 256);
    const campaign = await resolveCampaign(callSid, customField);
    if (!campaign) return sendText(res, 404, 'Campaign not found', req.method === 'HEAD');
    const body = await greetingText(campaign);
    return sendText(res, 200, body, req.method === 'HEAD');
  } catch (error) {
    console.error('[exotel:greeting:error]', { message: error.message });
    return sendText(res, 503, 'Greeting content is unavailable', req.method === 'HEAD');
  }
}

export default router;
