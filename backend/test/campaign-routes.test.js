import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import campaignsRouter from '../src/routes/campaigns.js';

async function createTestServer(t) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/campaigns', campaignsRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/api/campaigns`;
}

test('returns only selected-campaign contacts for dashboard filters', async (t) => {
  let listQuery;
  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT id FROM campaigns')) return { rows: [{ id: 12 }], rowCount: 1 };
    if (sql.includes('SELECT COUNT(*)::int AS count')) {
      assert.match(sql, /c\.attempts > 0/);
      assert.deepEqual(params, [12]);
      return { rows: [{ count: 1 }], rowCount: 1 };
    }
    if (sql.includes('SELECT c.id AS contact_id')) {
      listQuery = { sql, params };
      return {
        rows: [{
          contact_id: 44,
          campaign_id: 12,
          campaign_name: 'Selected campaign',
          phone_e164: '+919876543210',
          call_status: 'completed',
          interest_status: 'yes',
          attempts: 1,
          recording_url: null,
          transcript: null,
        }],
        rowCount: 1,
      };
    }
    throw new Error(`Unexpected SQL in campaign route test: ${sql}`);
  });

  const baseUrl = await createTestServer(t);
  const response = await fetch(`${baseUrl}/12/contacts?filter=called&offset=0&limit=100`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.count, 1);
  assert.equal(body.contacts[0].campaign_id, 12);
  assert.match(listQuery.sql, /WHERE c\.campaign_id=\$1 AND c\.attempts > 0/);
  assert.deepEqual(listQuery.params, [12, 100, 0]);
});

test('bulk add normalizes numbers and reports duplicates and invalid entries', async (t) => {
  const storedPhones = new Set(['+919876543210']);
  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT id FROM campaigns')) return { rows: [{ id: 12 }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO contacts')) {
      const phone = params[2];
      if (storedPhones.has(phone)) return { rows: [], rowCount: 0 };
      storedPhones.add(phone);
      return { rows: [{ id: storedPhones.size }], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in bulk contact test: ${sql}`);
  });

  const baseUrl = await createTestServer(t);
  const response = await fetch(`${baseUrl}/12/contacts/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ numbers: '9876543210, +91-98765-43210; 8123456789\n1234567890' }),
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.inserted, 1);
  assert.equal(body.valid, 2);
  assert.equal(body.duplicates, 2);
  assert.equal(body.invalid, 1);
  assert.equal(storedPhones.has('+918123456789'), true);
});

test('requires explicit consent before the campaign start endpoint proceeds', async (t) => {
  let queryCount = 0;
  t.mock.method(pool, 'query', async () => {
    queryCount += 1;
    return { rows: [], rowCount: 0 };
  });

  const baseUrl = await createTestServer(t);
  const response = await fetch(`${baseUrl}/12/start`, { method: 'POST' });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.match(body.error, /consented to calls/);
  assert.equal(queryCount, 0);
});

test('validates Exotel configuration before changing campaign or contact state', async (t) => {
  const keys = [
    'EXOTEL_SID',
    'EXOTEL_API_KEY',
    'EXOTEL_API_TOKEN',
    'EXOTEL_SUBDOMAIN',
    'EXOTEL_API_HOST',
    'EXOTEL_PHONE_NUMBER',
    'EXOPHONE',
    'EXOTEL_CALLER_ID',
    'EXOTEL_APP_ID',
    'EXOTEL_FLOW_URL',
    'PUBLIC_BASE_URL',
    'EXOTEL_WEBHOOK_TOKEN',
    'EXOTEL_DEV_MODE',
    'NODE_ENV',
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.NODE_ENV = 'production';
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const statements = [];
  t.mock.method(pool, 'query', async (sql) => {
    statements.push(sql);
    if (sql.startsWith('SELECT * FROM campaigns')) {
      return {
        rows: [{ id: 12, status: 'draft', pitch_mode: 'tts', pitch_text: 'Test pitch', max_retries: 1 }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const baseUrl = await createTestServer(t);
  const response = await fetch(`${baseUrl}/12/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consent_confirmed: true,
      recording_consent_confirmed: true,
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.error, 'Exotel configuration is invalid');
  assert.equal(statements.length, 1);
  assert.match(statements[0], /SELECT \* FROM campaigns/);
});
