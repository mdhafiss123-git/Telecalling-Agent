import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { app } from '../src/server.js';
import { pool } from '../src/db/pool.js';

const DASHBOARD_TOKEN = randomBytes(32).toString('hex');
const EXOTEL_TOKEN = randomBytes(32).toString('hex');
const originalFetch = globalThis.fetch;

async function listen(t) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function setEnvironment(t, values) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function dashboardHeaders() {
  return { Authorization: `Bearer ${DASHBOARD_TOKEN}` };
}

function compatibleWav() {
  const buffer = Buffer.alloc(45);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(37, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(1, 40);
  return buffer;
}

test('mounted campaign contacts API returns selected campaign details and rejects unauthenticated access', async (t) => {
  setEnvironment(t, { DASHBOARD_API_TOKEN: `  ${DASHBOARD_TOKEN}  ` });
  let queries = 0;
  t.mock.method(pool, 'query', async (sql) => {
    queries += 1;
    if (sql.startsWith('SELECT id FROM campaigns')) return { rows: [{ id: 12 }], rowCount: 1 };
    if (sql.includes('SELECT COUNT(*)::int AS count')) return { rows: [{ count: 1 }], rowCount: 1 };
    if (sql.includes('SELECT c.id AS contact_id')) {
      return {
        rows: [{
          contact_id: 44,
          campaign_id: 12,
          campaign_name: 'Mounted API campaign',
          name: 'Test customer',
          phone_e164: '+919876543210',
          recording_available: false,
        }],
        rowCount: 1,
      };
    }
    throw new Error(`Unexpected mounted contacts query: ${sql}`);
  });

  const baseUrl = await listen(t);
  const unauthorized = await fetch(`${baseUrl}/api/campaigns/12/contacts`);
  assert.equal(unauthorized.status, 401);
  assert.equal(queries, 0);

  const invalid = await fetch(`${baseUrl}/api/campaigns/12/contacts`, {
    headers: { Authorization: 'Bearer invalid-dashboard-token' },
  });
  assert.equal(invalid.status, 401);
  assert.equal(queries, 0);

  const response = await fetch(`${baseUrl}/api/campaigns/12/contacts?filter=total`, {
    headers: dashboardHeaders(),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.contacts[0].campaign_name, 'Mounted API campaign');
  assert.equal(body.contacts[0].recording_available, false);
});

test('mounted Exotel greeting serves TTS, private-storage audio, and HEAD with exact text/plain headers', async (t) => {
  setEnvironment(t, {
    EXOTEL_WEBHOOK_TOKEN: EXOTEL_TOKEN,
    EXOTEL_TTS_FALLBACK_URL: '',
    EXOTEL_TTS_FALLBACK_TOKEN: '',
    SUPABASE_URL: 'https://storage.example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-storage-service-role-key',
    SUPABASE_AUDIO_BUCKET: 'campaign-audio',
  });
  let campaign = {
    contact_id: 44,
    campaign_id: 12,
    pitch_mode: 'tts',
    pitch_text: 'Saved campaign pitch.',
    pitch_audio_url: null,
    pitch_audio_path: null,
  };
  t.mock.method(pool, 'query', async (sql) => {
    if (sql.includes('FROM call_logs l')) return { rows: [campaign], rowCount: 1 };
    throw new Error(`Unexpected mounted greeting query: ${sql}`);
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/storage/v1/object/sign/')) {
      assert.match(String(url), /\/storage\/v1\/object\/sign\/campaign-audio\/campaign-pitches\/speech\.wav$/);
      assert.equal(options.method, 'POST');
      return new Response(JSON.stringify({
        signedURL: '/storage/v1/object/sign/campaign-audio/campaign-pitches/speech.wav?token=temporary',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(url, options);
  });

  const baseUrl = await listen(t);
  const greetingUrl = `${baseUrl}/api/exotel/greeting?token=${EXOTEL_TOKEN}&CallSid=call-sid-1`;
  const response = await fetch(greetingUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'Saved campaign pitch.');

  const head = await fetch(greetingUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/plain');
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('Saved campaign pitch.')));
  assert.equal(await head.text(), '');

  campaign = {
    ...campaign,
    pitch_mode: 'audio_upload',
    pitch_text: null,
    pitch_audio_path: 'campaign-pitches/speech.wav',
  };
  const audio = await fetch(greetingUrl);
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'text/plain');
  assert.match(await audio.text(), /^https:\/\/storage\.example\.supabase\.co\/storage\/v1\/object\/sign\/campaign-audio\/campaign-pitches\/speech\.wav\?token=temporary$/);
});

test('mounted Exotel greeting resolves a callback before CallSid persistence from validated CustomField', async (t) => {
  setEnvironment(t, { EXOTEL_WEBHOOK_TOKEN: EXOTEL_TOKEN });
  let callLogLookup = 0;
  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.includes('FROM call_logs l')) {
      callLogLookup += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM contacts c') && sql.includes('WHERE c.id=$1 AND c.campaign_id=$2')) {
      assert.deepEqual(params, [44, 12]);
      return {
        rows: [{
          contact_id: 44,
          campaign_id: 12,
          pitch_mode: 'audio_url',
          pitch_text: null,
          pitch_audio_url: 'https://cdn.example.test/pitches/hello.wav',
          pitch_audio_path: null,
        }],
        rowCount: 1,
      };
    }
    throw new Error(`Unexpected early greeting query: ${sql}`);
  });

  const baseUrl = await listen(t);
  const customField = encodeURIComponent(JSON.stringify({ contact_id: 44, campaign_id: 12 }));
  const response = await fetch(
    `${baseUrl}/api/exotel/greeting?token=${EXOTEL_TOKEN}&CallSid=not-yet-persisted&CustomField=${customField}`
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'https://cdn.example.test/pitches/hello.wav');
  assert.equal(callLogLookup, 1);
});

test('mounted Exotel greeting uses configured TTS fallback and stores validated audio privately', async (t) => {
  setEnvironment(t, {
    EXOTEL_WEBHOOK_TOKEN: EXOTEL_TOKEN,
    EXOTEL_TTS_FALLBACK_URL: 'https://tts.example.test/synthesize',
    EXOTEL_TTS_FALLBACK_TOKEN: 'tts-service-token',
    SUPABASE_URL: 'https://storage.example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-storage-service-role-key',
    SUPABASE_AUDIO_BUCKET: 'campaign-audio',
  });
  t.mock.method(pool, 'query', async () => ({
    rows: [{
      contact_id: 44,
      campaign_id: 12,
      pitch_mode: 'tts',
      pitch_text: 'Fallback pitch',
      pitch_audio_url: null,
      pitch_audio_path: null,
    }],
    rowCount: 1,
  }));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = String(url);
    if (target === 'https://tts.example.test/synthesize') {
      requests.push({ target, options });
      return new Response(compatibleWav(), { status: 200, headers: { 'Content-Type': 'audio/wav' } });
    }
    if (target.includes('/storage/v1/object/sign/')) {
      requests.push({ target, options });
      return new Response(JSON.stringify({
        signedURL: '/storage/v1/object/sign/campaign-audio/generated.wav?token=private',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/storage/v1/object/campaign-audio/')) {
      requests.push({ target, options });
      return new Response('{}', { status: 200 });
    }
    return originalFetch(url, options);
  });

  const baseUrl = await listen(t);
  const response = await fetch(
    `${baseUrl}/api/exotel/greeting?token=${EXOTEL_TOKEN}&CallSid=tts-fallback-sid`
  );
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.match(body, /^https:\/\/storage\.example\.supabase\.co\/storage\/v1\/object\/sign\/campaign-audio\/generated\.wav\?token=private$/);
  const ttsRequest = requests.find((entry) => entry.target === 'https://tts.example.test/synthesize');
  assert.deepEqual(JSON.parse(ttsRequest.options.body), {
    text: 'Fallback pitch',
    format: 'wav',
    sample_rate_hz: 8000,
    channels: 1,
    bit_depth: 16,
  });
  assert.match(requests.find((entry) => entry.target.includes('/storage/v1/object/campaign-audio/')).target, /\.wav$/);
});

test('mounted recording playback requires dashboard authentication and recording consent', async (t) => {
  setEnvironment(t, { DASHBOARD_API_TOKEN: DASHBOARD_TOKEN });
  let consentTimestamp = new Date();
  t.mock.method(pool, 'query', async () => ({
    rows: [{
      provider_call_sid: 'recording-call-1',
      recording_url: 'https://s3-ap-southeast-1.amazonaws.com/exotelrecordings/call.mp3',
      status: 'completed',
      recording_consent_confirmed_at: consentTimestamp,
      created_at: new Date(Date.now() + 1000),
    }],
    rowCount: 1,
  }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('amazonaws.com')) {
      return new Response('actual-provider-audio', {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }
    return originalFetch(url, options);
  });

  const baseUrl = await listen(t);
  const path = `${baseUrl}/api/leads/44/recording`;
  const unauthorized = await fetch(path);
  assert.equal(unauthorized.status, 401);

  const allowed = await fetch(path, { headers: dashboardHeaders() });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('content-type'), 'audio/mpeg');
  assert.equal(await allowed.text(), 'actual-provider-audio');

  consentTimestamp = null;
  const denied = await fetch(path, { headers: dashboardHeaders() });
  assert.equal(denied.status, 403);
});

test('mounted Gather callback accepts Exotel CallSid and DigitsPressed fields and returns ExoML', async (t) => {
  setEnvironment(t, { EXOTEL_WEBHOOK_TOKEN: EXOTEL_TOKEN });
  t.mock.method(pool, 'query', async (sql) => {
    if (sql.startsWith('SELECT contact_id FROM call_logs')) {
      return { rows: [{ contact_id: 44 }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id,campaign_id FROM contacts')) {
      return { rows: [{ id: 44, campaign_id: 12 }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO dtmf_events')) return { rows: [{ id: 1 }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO call_logs (contact_id,provider_call_sid')) {
      return { rows: [{ id: 1, contact_id: 44, dtmf_input: '1' }], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE contacts c')) return { rows: [{ id: 44 }], rowCount: 1 };
    if (sql.startsWith('UPDATE call_logs SET classification_reason')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected mounted Gather query: ${sql}`);
  });

  const baseUrl = await listen(t);
  const response = await fetch(
    `${baseUrl}/api/webhooks/exotel/dtmf?token=${EXOTEL_TOKEN}&attempt=1`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'gather-call-sid', DigitsPressed: '1' }),
    }
  );
  const xml = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/xml/);
  assert.match(xml, /<Response>/);
  assert.match(xml, /Thank you/);
  assert.match(xml, /<Hangup\/>/);
});
