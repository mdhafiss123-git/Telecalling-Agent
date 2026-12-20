import { query } from '../db/pool.js';

const runningCampaigns = new Set();
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10) return `0${digits}`;
  return digits;
}

function getExotelBaseHost() {
  const raw = (process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com').trim();
  return raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function hasExotelConfig() {
  return Boolean(
    process.env.EXOTEL_SID &&
    process.env.EXOTEL_API_KEY &&
    process.env.EXOTEL_API_TOKEN &&
    (process.env.EXOTEL_PHONE_NUMBER || process.env.EXOTEL_EXOPHONE)
  );
}

async function placeExotelCall(contact, campaign) {
  const sid = process.env.EXOTEL_SID.trim();
  const apiKey = process.env.EXOTEL_API_KEY.trim();
  const apiToken = process.env.EXOTEL_API_TOKEN.trim();
  const callerId = (process.env.EXOTEL_PHONE_NUMBER || process.env.EXOTEL_EXOPHONE).trim();
  const host = getExotelBaseHost();
  const toPhone = normalizePhone(contact.phone || contact.phone_number);

  if (!toPhone) {
    throw new Error('Contact phone number missing/invalid');
  }

  const publicBase = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const statusCallbackUrl = publicBase
    ? `${publicBase}/api/webhooks/exotel/status`
    : '';

  const flowUrl = (process.env.EXOTEL_FLOW_URL || '').trim()
    || `http://my.exotel.com/${sid}/exoml/start_voice/${process.env.EXOTEL_APP_ID || ''}`;

  const endpoint = `https://${host}/v1/Accounts/${encodeURIComponent(sid)}/Calls/connect.json`;
  const authHeader = 'Basic ' + Buffer.from(`${apiKey}:${apiToken}`).toString('base64');

  const params = new URLSearchParams();
  params.set('From', toPhone);
  params.set('CallerId', callerId);
  if (process.env.EXOTEL_FLOW_URL || process.env.EXOTEL_APP_ID) {
    params.set('Url', flowUrl);
  }
  params.set('CustomField', JSON.stringify({ contact_id: contact.id, campaign_id: campaign.id }));
  if (statusCallbackUrl) {
    params.set('StatusCallback', statusCallbackUrl);
    params.append('StatusCallbackEvents[0]', 'terminal');
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  if (!res.ok) {
    const msg = data?.RestException?.Message || data?.message || text || `HTTP ${res.status}`;
    throw new Error(`Exotel API error (${res.status}): ${msg}`);
  }

  const callObj = data?.Call || data;
  const providerCallSid = callObj?.Sid || callObj?.CallSid || `exotel_${Date.now()}_${contact.id}`;
  const status = String(callObj?.Status || 'queued').toLowerCase();

  return {
    providerCallSid,
    status,
    note: `Exotel call placed (${status})`,
  };
}

async function placeCallStub(contact, campaign) {
  if (!hasExotelConfig()) {
    await sleep(150);
    return {
      providerCallSid: `stub_${Date.now()}_${contact.id}`,
      status: 'stub-queued',
      note: 'Exotel env vars not fully set; simulated call placement.',
    };
  }
  return placeExotelCall(contact, campaign);
}

async function processContact(contact, campaign) {
  const clientSid = `local_${contact.id}_${Date.now()}`;
  try {
    await query("UPDATE contacts SET call_status='dialing', attempts = attempts + 1, updated_at=NOW(), last_error=NULL WHERE id=$1", [contact.id]);
    await query(
      `INSERT INTO call_logs (contact_id, provider_call_sid, status)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider_call_sid) DO NOTHING`,
      [contact.id, clientSid, 'dialing']
    );

    const result = await placeCallStub(contact, campaign);
    await query(
      'UPDATE call_logs SET provider_call_sid=$1, status=$2 WHERE contact_id=$3 AND provider_call_sid=$4',
      [result.providerCallSid, result.status, contact.id, clientSid]
    );

    if (!hasExotelConfig()) {
      await query(
        "UPDATE contacts SET call_status='completed', interest_status='uncertain', updated_at=NOW(), last_error=$2 WHERE id=$1",
        [contact.id, result.note]
      );
      await query(
        "UPDATE call_logs SET status='completed', duration_sec=0, classification_reason=$2 WHERE contact_id=$1 AND provider_call_sid=$3",
        [contact.id, 'Stub call: no telephony connected; marked uncertain.', result.providerCallSid]
      );
    }
  } catch (err) {
    console.error('processContact error', { contactId: contact.id, err: err.message });
    const attemptsRes = await query('SELECT attempts FROM contacts WHERE id=$1', [contact.id]);
    const attempts = attemptsRes.rows[0]?.attempts ?? 1;
    const maxRetries = Number(campaign.max_retries ?? 1);
    const finalStatus = attempts >= (maxRetries + 1) ? 'failed' : 'ready';
    await query('UPDATE contacts SET call_status=$2, last_error=$3, updated_at=NOW() WHERE id=$1', [contact.id, finalStatus, err.message.slice(0, 1000)]);
    await query('UPDATE call_logs SET status=$2, classification_reason=$3 WHERE contact_id=$1 AND provider_call_sid=$4', [contact.id, 'failed', `Dial error: ${err.message}`.slice(0, 1000), clientSid]);
  }
}

export async function startCampaignRun(campaignId, { concurrency = 2 } = {}) {
  if (runningCampaigns.has(String(campaignId))) {
    return { started: false, reason: 'Campaign is already running in this process.' };
  }
  runningCampaigns.add(String(campaignId));

  (async () => {
    try {
      const campRes = await query('SELECT * FROM campaigns WHERE id=$1', [campaignId]);
      const campaign = campRes.rows[0];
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
          [campaignId, maxRetries, concurrency]
        );

        if (batch.rows.length === 0) {
          const dialing = await query("SELECT COUNT(*)::int AS c FROM contacts WHERE campaign_id=$1 AND call_status='dialing'", [campaignId]);
          if ((dialing.rows[0]?.c || 0) === 0) {
            await query("UPDATE campaigns SET status='completed' WHERE id=$1 AND status='running'", [campaignId]);
            break;
          }
          await sleep(1000);
          continue;
        }

        await Promise.all(batch.rows.map((c) => processContact(c, campaign)));
        await sleep(200);
      }
    } catch (err) {
      console.error('Campaign runner error', { campaignId, err });
    } finally {
      runningCampaigns.delete(String(campaignId));
    }
  })().catch((err) => console.error('Unhandled campaign runner error', err));

  return { started: true };
}

export function isCampaignRunningLocally(campaignId) {
  return runningCampaigns.has(String(campaignId));
}
