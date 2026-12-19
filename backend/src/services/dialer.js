import { query } from '../db/pool.js';

const runningCampaigns = new Set();
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function placeCallStub(contact) {
  await sleep(150);
  if (!process.env.EXOTEL_API_KEY) {
    return {
      providerCallSid: `stub_${Date.now()}_${contact.id}`,
      status: 'stub-queued',
      note: 'EXOTEL_API_KEY not set; simulated call placement.',
    };
  }
  // TODO: Integrate Exotel outbound call API here.
  return {
    providerCallSid: `exotel_pending_${Date.now()}_${contact.id}`,
    status: 'queued',
    note: 'Exotel integration placeholder (API key present but call not implemented).',
  };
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

    const result = await placeCallStub(contact);
    await query(
      'UPDATE call_logs SET provider_call_sid=$1, status=$2 WHERE contact_id=$3 AND provider_call_sid=$4',
      [result.providerCallSid, result.status, contact.id, clientSid]
    );

    // Stub mode: mark completed/uncertain so the demo works without telephony callbacks.
    if (!process.env.EXOTEL_API_KEY) {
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
