import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import leadsRouter from '../src/routes/leads.js';

test('reports selected-campaign call outcomes including unclassified contacts', async (t) => {
  const statements = [];
  t.mock.method(pool, 'query', async (sql, params = []) => {
    statements.push(sql);
    assert.deepEqual(params, [12]);
    if (sql.includes('SELECT COUNT(*)::int AS count')) {
      return { rows: [{ count: 1 }], rowCount: 1 };
    }
    return {
      rows: [{
        contact_id: 44,
        campaign_id: 12,
        campaign_name: 'Selected campaign',
        name: 'Test contact',
        phone_e164: '+919876543210',
        interest_status: 'unclassified',
        call_status: 'ready',
        last_call_status: 'no-answer',
        duration_sec: 0,
        recording_url: null,
        transcript: null,
      }],
      rowCount: 1,
    };
  });

  const app = express();
  app.use('/api/leads', leadsRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/leads?interest=all&outcome=no-answer&campaign_id=12`
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.count, 1);
  assert.equal(body.leads[0].interest_status, 'unclassified');
  assert.equal(body.leads[0].last_call_status, 'no-answer');
  assert.match(statements[0] + statements[1], /cl\.status='no-answer'/);
});
