import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import { processDtmfInput } from '../src/services/webhook-status.js';

function installDatabaseMock(t) {
  const callLogs = new Map();
  const events = new Set();
  const contact = { id: 7, campaignId: 3, interest: 'unclassified', source: 'none', followUp: false };
  let nextLogId = 1;

  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT contact_id FROM call_logs')) {
      const log = callLogs.get(params[0]);
      return { rows: log ? [{ contact_id: log.contactId }] : [], rowCount: log ? 1 : 0 };
    }
    if (sql.startsWith('SELECT id,campaign_id FROM contacts')) {
      return {
        rows: params[0] === contact.id ? [{ id: contact.id, campaign_id: contact.campaignId }] : [],
        rowCount: params[0] === contact.id ? 1 : 0,
      };
    }
    if (sql.includes('INSERT INTO dtmf_events')) {
      const key = params.join('|');
      if (events.has(key)) return { rows: [], rowCount: 0 };
      events.add(key);
      return { rows: [{ id: events.size }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO call_logs (contact_id,provider_call_sid')) {
      const [contactId, sid, digits] = params;
      const log = callLogs.get(sid) || {
        id: nextLogId++,
        contactId,
        dtmfInput: digits,
      };
      log.contactId ||= contactId;
      log.dtmfInput ??= digits;
      callLogs.set(sid, log);
      return {
        rows: [{ id: log.id, contact_id: log.contactId, dtmf_input: log.dtmfInput }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE contacts c')) {
      const [contactId, interest, source, followUp] = params;
      if (contactId === contact.id && contact.source !== 'dtmf') {
        contact.interest = interest;
        contact.source = source;
        contact.followUp = followUp;
        return { rows: [{ id: contact.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('UPDATE call_logs SET classification_reason')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO orphan_webhooks')) {
      return { rows: [{ id: 1 }], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in DTMF test: ${sql}`);
  });

  return { callLogs, contact, events };
}

test('records keypad 1 as interested with personal follow-up and ignores duplicate callbacks', async (t) => {
  const db = installDatabaseMock(t);
  const input = {
    providerCallSid: 'dtmf-sid-1',
    digits: '1',
    contactId: 7,
    attemptNumber: 1,
  };
  const first = await processDtmfInput(input);
  const duplicate = await processDtmfInput(input);

  assert.equal(first.interestStatus, 'yes');
  assert.equal(first.pendingFollowUp, true);
  assert.equal(db.contact.interest, 'yes');
  assert.equal(db.contact.followUp, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.events.size, 1);
});

test('records keypad 2 as not interested and no-input as uncertain', async (t) => {
  const db = installDatabaseMock(t);
  const noInput = await processDtmfInput({
    providerCallSid: 'dtmf-sid-timeout',
    digits: '',
    contactId: 7,
    attemptNumber: 2,
  });
  assert.equal(noInput.interestStatus, 'uncertain');
  assert.equal(db.contact.interest, 'uncertain');
  assert.equal(db.contact.followUp, false);

  db.contact.source = 'none';
  const notInterested = await processDtmfInput({
    providerCallSid: 'dtmf-sid-no',
    digits: '2',
    contactId: 7,
    attemptNumber: 1,
  });
  assert.equal(notInterested.interestStatus, 'no');
  assert.equal(db.contact.interest, 'no');
});

test('stores an early DTMF callback when the Call SID log is not inserted yet', async (t) => {
  const db = installDatabaseMock(t);
  const result = await processDtmfInput({
    providerCallSid: 'dtmf-early-sid',
    digits: '1',
    contactId: 7,
    attemptNumber: 1,
  });

  assert.equal(result.orphaned, false);
  assert.equal(db.callLogs.get('dtmf-early-sid').contactId, 7);
  assert.equal(db.contact.interest, 'yes');
});
