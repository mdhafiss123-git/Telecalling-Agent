import { query } from '../db/pool.js';
import { sanitizeProviderMessage } from './exotel.js';

const TERMINAL_STATUSES = ['completed', 'failed', 'busy', 'no-answer', 'canceled'];
const STATUS_ALIASES = new Map([
  ['complete', 'completed'],
  ['cancelled', 'canceled'],
  ['no_answer', 'no-answer'],
  ['in_progress', 'in-progress'],
]);
const KNOWN_STATUSES = new Set([
  ...TERMINAL_STATUSES,
  'queued',
  'initiated',
  'dialing',
  'ringing',
  'answered',
  'in-progress',
]);

export function normalizeProviderStatus(status) {
  const lowered = String(status || '').trim().toLowerCase().replace(/\s+/g, '-');
  const normalized = STATUS_ALIASES.get(lowered) || lowered;
  return KNOWN_STATUSES.has(normalized) ? normalized : null;
}

function failureReason(status, explicitReason) {
  if (explicitReason) return sanitizeProviderMessage(explicitReason);
  return `Exotel call ended with status: ${status}`;
}

async function saveOrphan(providerCallSid, eventType, payload) {
  const result = await query(
    'INSERT INTO orphan_webhooks (provider_call_sid, event_type, payload) VALUES ($1,$2,$3) RETURNING id',
    [providerCallSid, eventType, payload ?? {}]
  );
  return result.rows[0]?.id ?? null;
}

export async function processStatusUpdate({
  providerCallSid,
  status,
  durationSec = 0,
  recordingUrl = null,
  contactId = null,
  attemptNumber = null,
  error = null,
  payload = {},
}) {
  const normalizedStatus = normalizeProviderStatus(status);
  if (!normalizedStatus) {
    await saveOrphan(providerCallSid, 'unrecognized_status', payload);
    return { orphaned: true, ignored: true, reason: 'Missing or unrecognized call status' };
  }

  const normalizedContactId = Number.isInteger(Number(contactId)) && Number(contactId) > 0
    ? Number(contactId)
    : null;
  let validContactId = normalizedContactId;

  if (validContactId) {
    const contact = await query('SELECT id FROM contacts WHERE id=$1', [validContactId]);
    if (!contact.rows[0]) validContactId = null;
  }

  const existing = await query(
    'SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
    [providerCallSid]
  );
  if (existing.rowCount === 0 && !validContactId) {
    const orphanId = await saveOrphan(providerCallSid, 'status', payload);
    const racedLog = await query(
      'SELECT id, contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
      [providerCallSid]
    );
    if (!racedLog.rows[0]?.contact_id) {
      return { orphaned: true, reason: 'No matching call log or valid contact id' };
    }

    const result = await processStatusUpdate({
      providerCallSid,
      status,
      durationSec,
      recordingUrl,
      contactId: racedLog.rows[0].contact_id,
      attemptNumber,
      error,
      payload,
    });
    if (orphanId && !result.orphaned) {
      await query('UPDATE orphan_webhooks SET processed_at=NOW() WHERE id=$1', [orphanId]);
    }
    return result;
  }

  const safeDuration = Number.isFinite(Number(durationSec))
    ? Math.max(0, Math.floor(Number(durationSec)))
    : 0;
  const safeRecordingUrl = typeof recordingUrl === 'string' && recordingUrl.length <= 2000
    ? recordingUrl
    : null;

  const callLog = await query(
    `INSERT INTO call_logs
       (contact_id, provider_call_sid, status, duration_sec, recording_url)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (provider_call_sid) DO UPDATE
     SET contact_id=COALESCE(call_logs.contact_id, EXCLUDED.contact_id),
         status=CASE
           WHEN call_logs.status = ANY($6::text[]) THEN call_logs.status
           ELSE EXCLUDED.status
         END,
         duration_sec=GREATEST(call_logs.duration_sec, EXCLUDED.duration_sec),
         recording_url=COALESCE(EXCLUDED.recording_url, call_logs.recording_url)
     RETURNING id, contact_id, created_at, status`,
    [
      validContactId,
      providerCallSid,
      normalizedStatus,
      safeDuration,
      safeRecordingUrl,
      TERMINAL_STATUSES,
    ]
  );

  const log = callLog.rows[0];
  const resolvedContactId = log?.contact_id;
  if (!resolvedContactId) {
    await saveOrphan(providerCallSid, 'status', payload);
    return { orphaned: true, reason: 'Call log has no contact id' };
  }

  const isFailure = TERMINAL_STATUSES.includes(normalizedStatus) && normalizedStatus !== 'completed';
  const contactFailure = isFailure ? failureReason(normalizedStatus, error) : null;

  const contactUpdate = await query(
    `UPDATE contacts AS c
     SET call_status = CASE
           WHEN $2 = 'completed' THEN 'completed'
           WHEN $2 = ANY($5::text[]) THEN
             CASE
               WHEN c.attempts <= COALESCE(
                 (SELECT max_retries FROM campaigns WHERE id=c.campaign_id),
                 1
               ) THEN 'ready'
               ELSE 'failed'
             END
           ELSE 'dialing'
         END,
         last_error = CASE
           WHEN $2 = 'completed' THEN NULL
           WHEN $2 = ANY($5::text[]) THEN $3
           ELSE c.last_error
         END,
         updated_at=NOW()
     WHERE c.id=$1
       AND c.call_status='dialing'
       AND ($4::int IS NULL OR c.attempts=$4)
       AND NOT EXISTS (
         SELECT 1
         FROM call_logs newer
         WHERE newer.contact_id=c.id
           AND (newer.created_at, newer.id) > (
             SELECT current.created_at, current.id
             FROM call_logs current
             WHERE current.id=$6
           )
       )
     RETURNING c.id`,
    [
      resolvedContactId,
      normalizedStatus,
      contactFailure,
      Number.isInteger(Number(attemptNumber)) && Number(attemptNumber) > 0
        ? Number(attemptNumber)
        : null,
      TERMINAL_STATUSES,
      log.id,
    ]
  );

  return {
    orphaned: false,
    providerCallSid,
    status: log.status,
    contactUpdated: contactUpdate.rowCount === 1,
  };
}

function parseCustomField(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function callbackDuration(call) {
  const conversationDuration = Number(
    call.ConversationDuration ??
    call.conversation_duration ??
    call.ConversationDurationSeconds ??
    call.conversation_duration_sec
  );
  if (Number.isFinite(conversationDuration) && conversationDuration >= 0) {
    return Math.floor(conversationDuration);
  }
  const legDurations = Array.isArray(call.Legs)
    ? call.Legs.map((leg) => Number(leg?.OnCallDuration)).filter((duration) => Number.isFinite(duration) && duration >= 0)
    : [];
  if (legDurations.length) return Math.floor(Math.max(...legDurations));
  const totalDuration = Number(call.Duration ?? call.duration_sec ?? 0);
  return Number.isFinite(totalDuration) && totalDuration >= 0 ? Math.floor(totalDuration) : 0;
}

export async function reconcileOrphanStatusCallbacks(providerCallSid, contactId, attemptNumber) {
  const orphanRows = await query(
    `SELECT id, payload
     FROM orphan_webhooks
     WHERE provider_call_sid=$1 AND event_type='status' AND processed_at IS NULL
     ORDER BY received_at ASC, id ASC`,
    [providerCallSid]
  );

  for (const orphan of orphanRows.rows) {
    const payload = orphan.payload && typeof orphan.payload === 'object' ? orphan.payload : {};
    const call = payload.Call || payload.call || payload;
    const customField = parseCustomField(call.CustomField ?? payload.CustomField);
    const status = call.Status ?? call.CallStatus ?? call.status;
    if (!normalizeProviderStatus(status)) continue;

    const result = await processStatusUpdate({
      providerCallSid,
      status,
      durationSec: callbackDuration(call),
      recordingUrl: call.RecordingUrl ?? call.recording_url ?? null,
      contactId: customField.contact_id ?? contactId,
      attemptNumber: customField.attempt_number ?? attemptNumber,
      error: call.Error ?? call.ErrorMessage ?? call.DetailedStatus ?? call.Reason ?? null,
      payload,
    });
    if (!result.orphaned) {
      await query('UPDATE orphan_webhooks SET processed_at=NOW() WHERE id=$1', [orphan.id]);
    }
  }
}

export async function processDtmfInput({
  providerCallSid,
  digits,
  contactId = null,
  attemptNumber = null,
  finalResponse = true,
  payload = {},
}) {
  const rawDigits = digits === undefined || digits === null ? '' : String(digits).trim();
  if (rawDigits.length > 16) return { accepted: false, reason: 'Invalid DTMF payload' };
  const eventType = rawDigits === '1' || rawDigits === '2'
    ? 'digit'
    : rawDigits
      ? 'invalid'
      : 'timeout';

  const existing = await query(
    'SELECT contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
    [providerCallSid]
  );
  const resolvedContactId = existing.rows[0]?.contact_id ||
    (Number.isInteger(Number(contactId)) && Number(contactId) > 0 ? Number(contactId) : null);
  if (!resolvedContactId) {
    const orphanId = await saveOrphan(providerCallSid, 'dtmf', {
      ...payload,
      DigitsPressed: rawDigits || null,
      AttemptNumber: attemptNumber,
      FinalResponse: finalResponse,
    });
    const racedLog = await query(
      'SELECT contact_id FROM call_logs WHERE provider_call_sid=$1 LIMIT 1',
      [providerCallSid]
    );
    if (!racedLog.rows[0]?.contact_id) return { accepted: false, orphaned: true };
    const result = await processDtmfInput({
      providerCallSid,
      digits: rawDigits,
      contactId: racedLog.rows[0].contact_id,
      attemptNumber,
      finalResponse,
      payload,
    });
    if (orphanId && result.accepted) {
      await query('UPDATE orphan_webhooks SET processed_at=NOW() WHERE id=$1', [orphanId]);
    }
    return result;
  }

  const contactResult = await query(
    'SELECT id,campaign_id FROM contacts WHERE id=$1',
    [resolvedContactId]
  );
  if (!contactResult.rows[0]) {
    await saveOrphan(providerCallSid, 'dtmf', payload);
    return { accepted: false, orphaned: true };
  }

  const safeAttempt = Number.isInteger(Number(attemptNumber)) && Number(attemptNumber) > 0
    ? Number(attemptNumber)
    : 0;
  const insertedEvent = await query(
    `INSERT INTO dtmf_events
       (provider_call_sid,contact_id,campaign_id,attempt_number,event_type,digits)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      providerCallSid,
      resolvedContactId,
      contactResult.rows[0].campaign_id,
      safeAttempt,
      eventType,
      rawDigits || null,
    ]
  );
  if (insertedEvent.rowCount === 0) {
    return { accepted: true, duplicate: true, orphaned: false };
  }
  if (!finalResponse) {
    return { accepted: true, duplicate: false, final: false, orphaned: false };
  }

  const interestStatus = rawDigits === '1' ? 'yes' : rawDigits === '2' ? 'no' : 'uncertain';
  const interestSource = eventType === 'digit'
    ? 'dtmf'
    : eventType === 'invalid'
      ? 'dtmf_invalid'
      : 'ivr_timeout';
  const pendingFollowUp = rawDigits === '1';
  const callLogResult = await query(
    `INSERT INTO call_logs (contact_id,provider_call_sid,status,duration_sec,dtmf_input)
     VALUES ($1,$2,'in-progress',0,$3)
     ON CONFLICT (provider_call_sid) DO UPDATE
     SET contact_id=COALESCE(call_logs.contact_id,EXCLUDED.contact_id),
         dtmf_input=CASE
           WHEN call_logs.dtmf_input IS NULL THEN EXCLUDED.dtmf_input
           ELSE call_logs.dtmf_input
         END
     RETURNING id,contact_id,dtmf_input`,
    [resolvedContactId, providerCallSid, rawDigits || null]
  );
  const callLog = callLogResult.rows[0];
  if ((callLog.dtmf_input || '') !== rawDigits) {
    return {
      accepted: true,
      duplicate: true,
      orphaned: false,
      reason: 'A DTMF response was already recorded for this call',
    };
  }

  const contactUpdate = await query(
    `UPDATE contacts c
     SET interest_status=$2,
         interest_source=$3,
         pending_follow_up=$4,
         updated_at=NOW()
     WHERE c.id=$1
       AND ($5::int=0 OR c.attempts=$5)
       AND NOT EXISTS (
         SELECT 1
         FROM call_logs newer
         WHERE newer.contact_id=c.id
           AND (newer.created_at,newer.id) > (
             SELECT current.created_at,current.id
             FROM call_logs current
             WHERE current.id=$6
           )
       )
       AND c.interest_source <> 'dtmf'`,
    [
      callLog.contact_id,
      interestStatus,
      interestSource,
      pendingFollowUp,
      safeAttempt,
      callLog.id,
    ]
  );

  await query(
    'UPDATE call_logs SET classification_reason=$2 WHERE id=$1',
    [
      callLog.id,
      rawDigits === '1'
        ? 'Customer pressed 1; marked interested and pending personal follow-up.'
        : rawDigits === '2'
          ? 'Customer pressed 2; marked not interested.'
          : rawDigits
            ? `Customer pressed unsupported key ${rawDigits}; marked uncertain.`
            : 'No keypad response was received; marked uncertain.',
    ]
  );

  return {
    accepted: true,
    duplicate: false,
    orphaned: false,
    providerCallSid,
    dtmfInput: rawDigits || null,
    interestStatus,
    pendingFollowUp,
    contactUpdated: contactUpdate.rowCount === 1,
  };
}

export async function reconcileOrphanDtmfCallbacks(providerCallSid, contactId, attemptNumber) {
  const orphanRows = await query(
    `SELECT id,payload
     FROM orphan_webhooks
     WHERE provider_call_sid=$1 AND event_type='dtmf' AND processed_at IS NULL
     ORDER BY received_at ASC,id ASC`,
    [providerCallSid]
  );

  for (const orphan of orphanRows.rows) {
    const payload = orphan.payload && typeof orphan.payload === 'object' ? orphan.payload : {};
    const result = await processDtmfInput({
      providerCallSid,
      digits: payload.DigitsPressed ?? payload.digits ?? '',
      contactId,
      attemptNumber: payload.AttemptNumber ?? attemptNumber,
      finalResponse: payload.FinalResponse !== false,
      payload,
    });
    if (result.accepted) {
      await query('UPDATE orphan_webhooks SET processed_at=NOW() WHERE id=$1', [orphan.id]);
    }
  }
}
