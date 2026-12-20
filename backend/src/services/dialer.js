import { query } from '../db/pool.js';

const runningCampaigns = new Set();

const EXOTEL_SID = process.env.EXOTEL_SID || '';
const EXOTEL_API_KEY = process.env.EXOTEL_API_KEY || '';
const EXOTEL_API_TOKEN = process.env.EXOTEL_API_TOKEN || '';
const EXOTEL_SUBDOMAIN = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
const EXOTEL_PHONE_NUMBER = process.env.EXOTEL_PHONE_NUMBER || process.env.EXOPHONE || '09513886363';
const EXOTEL_CALLER_ID = process.env.EXOTEL_CALLER_ID || EXOTEL_PHONE_NUMBER;
const EXOTEL_APP_ID = process.env.EXOTEL_APP_ID || '';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d]/g, '');
  if (digits.length < 10) return null;
  if (digits.length === 10) return `0${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `0${digits.slice(2)}`;
  if (digits.length === 11 && digits.startsWith('0')) return digits;
  return digits;
}

function hasExotelConfig() {
  return Boolean(EXOTEL_SID && EXOTEL_API_KEY && EXOTEL_API_TOKEN);
}

async function placeExotelCall({ toPhone, contactId, campaignId, runId }) {
  const url = `https://${EXOTEL_SUBDOMAIN}/v1/Accounts/${encodeURIComponent(EXOTEL_SID)}/Calls/connect.json`;
  const authHeader = 'Basic ' + Buffer.from(`${EXOTEL_API_KEY}:${EXOTEL_API_TOKEN}`).toString('base64');

  const params = new URLSearchParams();
  params.set('From', EXOTEL_CALLER_ID);
  params.set('To', toPhone);
  params.set('CallerId', EXOTEL_CALLER_ID);

  if (EXOTEL_APP_ID) {
    params.set('Url', `http://my.exotel.com/${EXOTEL_SID}/exoml/start_voice/${EXOTEL_APP_ID}`);
  }

  const customField = JSON.stringify({
    contact_id: contactId,
    campaign_id: campaignId,
    run_id: runId || null,
  });
  params.set('CustomField', customField);

  if (PUBLIC_BASE_URL) {
    const callbackUrl = `${PUBLIC_BASE_URL}/api/webhooks/exotel/status`;
    params.set('StatusCallback', callbackUrl);
    params.set('StatusCallbackEvents[0]', 'terminal');
    params.set('StatusCallbackContentType', 'application/json');
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    const errMsg =
      parsed?.RestException?.Message ||
      parsed?.message ||
      text ||
      `Exotel HTTP ${res.status}`;
    throw new Error(`Exotel API error (${res.status}): ${errMsg}`);
  }

  const callSid =
    parsed?.Call?.Sid ||
    parsed?.Sid ||
    `exotel_${Date.now()}_${contactId}`;

  return { callSid, raw: parsed };
}

export async function processContact({ contact, campaign, runId = null }) {
  const contactId = contact?.id;
  const campaignId = contact?.campaign_id ?? campaign?.id;

  const rawPhone = contact?.phone_e164 || contact?.phone || contact?.phone_number;
  const toPhone = normalizePhone(rawPhone);

  if (!toPhone) {
    const errMsg = 'Contact phone number missing/invalid';
    if (contactId) {
      await query(
        `UPDATE contacts
         SET call_status = 'failed',
             attempts = COALESCE(attempts, 0) + 1,
             last_error = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [contactId, errMsg]
      );
    }
    throw new Error(errMsg);
  }

  await query(
    `UPDATE contacts
     SET call_status = 'dialing',
         attempts = COALESCE(attempts, 0) + 1,
         last_error = NULL,
         updated_at = NOW()
     WHERE id = $1`,
    [contactId]
  );

  let providerCallSid;
  let status = 'queued';

  if (hasExotelConfig()) {
    const exotelRes = await placeExotelCall({ toPhone, contactId, campaignId, runId });
    providerCallSid = exotelRes.callSid;
    status = 'initiated';
  } else {
    providerCallSid = `stub_${Date.now()}_${contactId}`;
    status = 'completed';
  }

  await query(
    `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec)
     VALUES ($1, $2, $3, 0)
     ON CONFLICT (provider_call_sid) DO UPDATE
     SET status = EXCLUDED.status`,
    [contactId, providerCallSid, status]
  );

  if (!hasExotelConfig()) {
    await query(
      `UPDATE contacts
       SET call_status = 'completed',
           updated_at = NOW()
       WHERE id = $1`,
      [contactId]
    );
  }

  return {
    ok: true,
    contactId,
    providerCallSid,
    toPhone,
    status,
  };
}

export async function startCampaignRun(campaignId, { concurrency = 2 } = {}) {
  const campaignKey = String(campaignId);
  if (runningCampaigns.has(campaignKey)) {
    return { started: false, reason: 'Campaign is already running in this process.' };
  }

  runningCampaigns.add(campaignKey);
  const batchSize = Math.max(1, Math.floor(Number(concurrency) || 2));

  (async () => {
    try {
      const campaignResult = await query('SELECT * FROM campaigns WHERE id=$1', [campaignId]);
      const campaign = campaignResult.rows[0];
      if (!campaign) return;

      const maxRetries = Number(campaign.max_retries ?? 1);
      while (true) {
        const current = await query('SELECT status FROM campaigns WHERE id=$1', [campaignId]);
        if (current.rows[0]?.status !== 'running') break;

        const batch = await query(
          `SELECT * FROM contacts
           WHERE campaign_id=$1 AND call_status='ready' AND attempts <= $2
           ORDER BY id ASC
           LIMIT $3`,
          [campaignId, maxRetries, batchSize]
        );

        if (batch.rows.length === 0) {
          const dialing = await query(
            "SELECT COUNT(*)::int AS count FROM contacts WHERE campaign_id=$1 AND call_status='dialing'",
            [campaignId]
          );
          if ((dialing.rows[0]?.count || 0) === 0) {
            await query("UPDATE campaigns SET status='completed' WHERE id=$1 AND status='running'", [campaignId]);
            break;
          }
          await sleep(1000);
          continue;
        }

        await Promise.all(batch.rows.map(async (contact) => {
          try {
            await processContact({ contact, campaign });
          } catch (err) {
            console.error('processContact error', { contactId: contact.id, err: err.message });
            const attemptsResult = await query('SELECT attempts FROM contacts WHERE id=$1', [contact.id]);
            const attempts = attemptsResult.rows[0]?.attempts ?? 1;
            const finalStatus = attempts >= maxRetries + 1 ? 'failed' : 'ready';
            await query(
              'UPDATE contacts SET call_status=$2, last_error=$3, updated_at=NOW() WHERE id=$1',
              [contact.id, finalStatus, String(err.message || err).slice(0, 1000)]
            );
          }
        }));
        await sleep(200);
      }
    } catch (err) {
      console.error('Campaign runner error', { campaignId, err });
    } finally {
      runningCampaigns.delete(campaignKey);
    }
  })();

  return { started: true };
}

export function isCampaignRunningLocally(campaignId) {
  return runningCampaigns.has(String(campaignId));
}
