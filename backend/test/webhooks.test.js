import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import webhooksRouter from '../src/routes/webhooks.js';

test('requires the shared token and accepts authenticated nested Exotel callbacks', async (t) => {
  const previousToken = process.env.EXOTEL_WEBHOOK_TOKEN;
  process.env.EXOTEL_WEBHOOK_TOKEN = 'webhook-secret-for-tests-with-more-than-32-characters';
  t.after(() => {
    if (previousToken === undefined) delete process.env.EXOTEL_WEBHOOK_TOKEN;
    else process.env.EXOTEL_WEBHOOK_TOKEN = previousToken;
  });

  let callLog;
  let contactStatus = 'dialing';
  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT id FROM contacts')) {
      return { rows: [{ id: 7 }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id, contact_id FROM call_logs')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO call_logs')) {
      callLog = {
        id: 1,
        contactId: params[0],
        status: params[2],
        duration: params[3],
      };
      return {
        rows: [{
          id: callLog.id,
          contact_id: callLog.contactId,
          created_at: new Date(),
          status: callLog.status,
        }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE contacts AS c')) {
      contactStatus = params[1] === 'completed' ? 'completed' : 'dialing';
      return { rows: [{ id: 7 }], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in webhook route test: ${sql}`);
  });

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/webhooks', webhooksRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/api/webhooks/exotel/status`;
  const unauthorized = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ CallSid: 'untrusted', Status: 'completed' }),
  });
  assert.equal(unauthorized.status, 401);

  const accepted = await fetch(`${baseUrl}?token=${encodeURIComponent(process.env.EXOTEL_WEBHOOK_TOKEN)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Call: {
        CallSid: 'nested-provider-sid',
        Status: 'completed',
        ConversationDuration: 26,
        Duration: 40,
        CustomField: JSON.stringify({ contact_id: 7, attempt_number: 1 }),
      },
    }),
  });
  const body = await accepted.json();

  assert.equal(accepted.status, 200);
  assert.equal(body.status, 'completed');
  assert.equal(callLog.duration, 26);
  assert.equal(contactStatus, 'completed');

  const form = new FormData();
  form.set('CallSid', 'form-provider-sid');
  form.set('Status', 'ringing');
  form.set('CustomField', JSON.stringify({ contact_id: 7, attempt_number: 1 }));
  const formAccepted = await fetch(baseUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.EXOTEL_WEBHOOK_TOKEN}` },
    body: form,
  });
  const formBody = await formAccepted.json();

  assert.equal(formAccepted.status, 200);
  assert.equal(formBody.status, 'ringing');
});
