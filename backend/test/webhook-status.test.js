import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db/pool.js';
import {
  processStatusUpdate,
  reconcileOrphanStatusCallbacks,
} from '../src/services/webhook-status.js';

function installDatabaseMock(t, { attempts = 1, maxRetries = 1 } = {}) {
  const callLogs = new Map();
  const orphans = [];
  const contact = { id: 7, attempts, maxRetries, status: 'dialing', lastError: null };
  let nextLogId = 1;

  t.mock.method(pool, 'query', async (sql, params = []) => {
    if (sql.startsWith('SELECT id FROM contacts')) {
      return { rows: [{ id: contact.id }], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id, contact_id FROM call_logs')) {
      const log = callLogs.get(params[0]);
      return {
        rows: log ? [{ id: log.id, contact_id: log.contactId }] : [],
        rowCount: log ? 1 : 0,
      };
    }

    if (sql.includes('INSERT INTO call_logs')) {
      const [contactId, sid, status, duration, recordingUrl, terminalStatuses] = params;
      const existing = callLogs.get(sid);
      if (existing) {
        if (!terminalStatuses.includes(existing.status)) existing.status = status;
        existing.duration = Math.max(existing.duration, duration);
        existing.recordingUrl = recordingUrl || existing.recordingUrl;
        existing.contactId ||= contactId;
        return {
          rows: [{
            id: existing.id,
            contact_id: existing.contactId,
            created_at: existing.createdAt,
            status: existing.status,
          }],
          rowCount: 1,
        };
      }

      const log = {
        id: nextLogId++,
        contactId,
        status,
        duration,
        recordingUrl,
        createdAt: new Date(nextLogId),
      };
      callLogs.set(sid, log);
      return {
        rows: [{
          id: log.id,
          contact_id: log.contactId,
          created_at: log.createdAt,
          status: log.status,
        }],
        rowCount: 1,
      };
    }

    if (sql.startsWith('UPDATE contacts AS c')) {
      const [contactId, status, error, attemptNumber, terminalStatuses, logId] = params;
      const log = [...callLogs.values()].find((item) => item.id === logId);
      const hasNewerLog = [...callLogs.values()].some(
        (item) => item.contactId === contactId && item.id > logId
      );
      if (
        contactId !== contact.id ||
        contact.status !== 'dialing' ||
        (attemptNumber !== null && attemptNumber !== contact.attempts) ||
        !log ||
        hasNewerLog
      ) {
        return { rows: [], rowCount: 0 };
      }

      if (status === 'completed') {
        contact.status = 'completed';
        contact.lastError = null;
      } else if (terminalStatuses.includes(status)) {
        contact.status = contact.attempts <= contact.maxRetries ? 'ready' : 'failed';
        contact.lastError = error;
      } else {
        contact.status = 'dialing';
      }
      return { rows: [{ id: contact.id }], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO orphan_webhooks')) {
      orphans.push(params);
      return { rows: [{ id: orphans.length }], rowCount: 1 };
    }

    if (sql.includes('SELECT id, payload') && sql.includes('FROM orphan_webhooks')) {
      return {
        rows: orphans
          .filter(([, eventType]) => eventType === 'status')
          .map(([providerCallSid, eventType, payload], index) => ({
            id: index + 1,
            providerCallSid,
            eventType,
            payload,
          }))
          .filter((row) => row.providerCallSid === params[0]),
        rowCount: 1,
      };
    }

    if (sql.startsWith('UPDATE orphan_webhooks')) {
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unexpected SQL in webhook test: ${sql}`);
  });

  return { callLogs, contact, orphans };
}

test('records no-answer as a failure and queues a permitted retry', async (t) => {
  const db = installDatabaseMock(t);
  const result = await processStatusUpdate({
    providerCallSid: 'sid-no-answer',
    status: 'no-answer',
    contactId: 7,
    attemptNumber: 1,
    payload: { Status: 'no-answer' },
  });

  assert.equal(result.status, 'no-answer');
  assert.equal(db.contact.status, 'ready');
  assert.equal(db.contact.lastError, 'Exotel call ended with status: no-answer');
});

test('marks completed calls completed and ignores duplicate active callbacks', async (t) => {
  const db = installDatabaseMock(t);
  await processStatusUpdate({
    providerCallSid: 'sid-completed',
    status: 'completed',
    durationSec: 24,
    contactId: 7,
    attemptNumber: 1,
  });
  const duplicate = await processStatusUpdate({
    providerCallSid: 'sid-completed',
    status: 'ringing',
    contactId: 7,
    attemptNumber: 1,
  });

  assert.equal(db.contact.status, 'completed');
  assert.equal(db.callLogs.get('sid-completed').status, 'completed');
  assert.equal(duplicate.contactUpdated, false);
  assert.equal(db.callLogs.get('sid-completed').duration, 24);
});

test('treats answered as an active call, not a completed call', async (t) => {
  const db = installDatabaseMock(t);
  const result = await processStatusUpdate({
    providerCallSid: 'sid-answered',
    status: 'answered',
    contactId: 7,
    attemptNumber: 1,
  });

  assert.equal(result.status, 'answered');
  assert.equal(db.contact.status, 'dialing');
});

test('accepts a callback before the call-log insert when CustomField identifies the contact', async (t) => {
  const db = installDatabaseMock(t);
  const result = await processStatusUpdate({
    providerCallSid: 'sid-before-insert',
    status: 'completed',
    contactId: 7,
    attemptNumber: 1,
    payload: {
      CallSid: 'sid-before-insert',
      CustomField: '{"contact_id":7,"attempt_number":1}',
    },
  });

  assert.equal(result.orphaned, false);
  assert.equal(db.callLogs.has('sid-before-insert'), true);
  assert.equal(db.contact.status, 'completed');
});

test('replays a default callback that arrived before the call-log insert without CustomField', async (t) => {
  const db = installDatabaseMock(t);
  const received = await processStatusUpdate({
    providerCallSid: 'sid-no-custom-field',
    status: 'completed',
    durationSec: 18,
    payload: {
      CallSid: 'sid-no-custom-field',
      Status: 'completed',
      ConversationDuration: 18,
    },
  });
  assert.equal(received.orphaned, true);

  db.callLogs.set('sid-no-custom-field', {
    id: 1,
    contactId: 7,
    status: 'initiated',
    duration: 0,
    recordingUrl: null,
    createdAt: new Date(1),
  });
  await reconcileOrphanStatusCallbacks('sid-no-custom-field', 7, 1);

  assert.equal(db.contact.status, 'completed');
  assert.equal(db.callLogs.get('sid-no-custom-field').status, 'completed');
});

test('does not complete contacts for missing or unrecognized provider status', async (t) => {
  const db = installDatabaseMock(t);
  const result = await processStatusUpdate({
    providerCallSid: 'sid-unknown',
    status: '',
    contactId: 7,
    payload: { CallSid: 'sid-unknown' },
  });

  assert.equal(result.ignored, true);
  assert.equal(db.contact.status, 'dialing');
  assert.equal(db.orphans.length, 1);
});

test('does not let a previous attempt callback overwrite the current attempt', async (t) => {
  const db = installDatabaseMock(t, { attempts: 2 });
  db.callLogs.set('sid-old-attempt', {
    id: 1,
    contactId: 7,
    status: 'initiated',
    duration: 0,
    recordingUrl: null,
    createdAt: new Date(1),
  });

  const result = await processStatusUpdate({
    providerCallSid: 'sid-old-attempt',
    status: 'no-answer',
    contactId: 7,
    attemptNumber: 1,
  });

  assert.equal(result.contactUpdated, false);
  assert.equal(db.contact.status, 'dialing');
});
