import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import webhooksRouter from '../src/routes/webhooks.js';

test('accepts authenticated Exotel DTMF form callbacks and returns ExoML', async (t) => {
  const previousToken = process.env.EXOTEL_WEBHOOK_TOKEN;
  process.env.EXOTEL_WEBHOOK_TOKEN = 'dtmf-webhook-secret-for-tests-more-than-32-characters';
  t.after(() => {
    if (previousToken === undefined) delete process.env.EXOTEL_WEBHOOK_TOKEN;
    else process.env.EXOTEL_WEBHOOK_TOKEN = previousToken;
  });

  let recordedDigits = null;
  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT contact_id FROM call_logs')) return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT id,campaign_id FROM contacts')) {
      return { rows: [{ id: 7, campaign_id: 3 }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO dtmf_events')) return { rows: [{ id: 1 }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO call_logs (contact_id,provider_call_sid')) {
      return {
        rows: [{ id: 1, contact_id: params[0], dtmf_input: params[2] }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE contacts c')) {
      recordedDigits = params[1] === 'yes' ? '1' : null;
      return { rows: [{ id: 7 }], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE call_logs SET classification_reason')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected SQL in DTMF route test: ${sql}`);
  });

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/webhooks', webhooksRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/webhooks/exotel/dtmf`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.EXOTEL_WEBHOOK_TOKEN}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      CallSid: 'dtmf-route-sid',
      DigitsPressed: '1',
      CustomField: JSON.stringify({ contact_id: 7, attempt_number: 1 }),
    }),
  });
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/xml/);
  assert.match(xml, /Thank you/);
  assert.match(xml, /<Hangup\/>/);
  assert.equal(recordedDigits, '1');
});
