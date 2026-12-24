import { query } from '../db/pool.js';
import { normalizeIndianPhone } from '../utils/phone.js';
import {
  ExotelCallError,
  ExotelConfigurationError,
  buildExotelCallRequest,
  maskPhone,
  requestExotelCall,
  sanitizeProviderMessage,
  validateExotelConfig,
} from './exotel.js';
import {
  reconcileOrphanDtmfCallbacks,
  reconcileOrphanStatusCallbacks,
} from './webhook-status.js';
import { createCampaignAudioSignedUrl } from './storage.js';

const runningCampaigns = new Set();
const PRESERVED_CALL_STATUSES = [
  'completed',
  'failed',
  'busy',
  'no-answer',
  'canceled',
  'ringing',
  'answered',
  'in-progress',
];
const RUNNER_POLL_MS = 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getExotelMode() {
  const result = validateExotelConfig();
  if (result.errors.length) throw new ExotelConfigurationError(result.errors);
  return result;
}

export async function processContact({ contact, campaign, runId = null }) {
  const contactId = contact?.id;
  const campaignId = contact?.campaign_id ?? campaign?.id;
  const providerConfig = getExotelMode();
  const rawPhone = contact?.phone_e164 || contact?.phone || contact?.phone_number;
  const recipientPhone = normalizeIndianPhone(rawPhone);

  if (!contactId || !campaignId) {
    throw new Error('Contact and campaign IDs are required to start a call');
  }

  if (!recipientPhone) {
    const message = 'Contact phone number is not a valid Indian mobile number';
    await query(
      `UPDATE contacts
       SET call_status='failed', last_error=$2, updated_at=NOW()
       WHERE id=$1`,
      [contactId, message]
    );
    const error = new Error(message);
    error.retryable = false;
    throw error;
  }

  const attemptResult = await query(
    `UPDATE contacts
     SET call_status='dialing',
         attempts=COALESCE(attempts, 0) + 1,
         last_error=NULL,
         updated_at=NOW()
     WHERE id=$1 AND call_status='ready'
     RETURNING attempts`,
    [contactId]
  );
  const attemptNumber = attemptResult.rows[0]?.attempts;
  if (!attemptNumber) throw new Error('Contact is no longer ready to be called');

  if (providerConfig.mode === 'simulation') {
    await query(
      `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec)
       VALUES ($1, NULL, 'simulated', 0)`,
      [contactId]
    );
    await query(
      `UPDATE contacts
       SET call_status='completed', last_error=NULL, updated_at=NOW()
       WHERE id=$1 AND attempts=$2`,
      [contactId, attemptNumber]
    );
    console.info('[dialer:simulation]', { contactId, attemptNumber });
    return { ok: true, contactId, providerCallSid: null, status: 'completed', simulated: true };
  }

  const { config } = providerConfig;
  const campaignForCall = campaign?.pitch_mode === 'audio_upload' && campaign.pitch_audio_path
    ? {
        ...campaign,
        pitch_audio_url: await createCampaignAudioSignedUrl(campaign.pitch_audio_path, 60 * 60),
      }
    : campaign;
  const request = buildExotelCallRequest({
    config,
    recipientPhone,
    contactId,
    campaign: campaignForCall,
    runId,
    attemptNumber,
  });
  console.info('[exotel:request]', {
    contactId,
    campaignId,
    attemptNumber,
    recipient: maskPhone(recipientPhone),
    callerId: maskPhone(config.callerId),
    apiHost: config.apiHost,
    hasFlow: Boolean(config.flowUrl),
  });

  let exotelResponse;
  try {
    exotelResponse = await requestExotelCall({ config, request });
  } catch (error) {
    if (error instanceof ExotelCallError && error.ambiguous) {
      await query(
        `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec)
         VALUES ($1, NULL, 'unknown', 0)`,
        [contactId]
      );
    }
    throw error;
  }

  await query(
    `INSERT INTO call_logs (contact_id, provider_call_sid, status, duration_sec)
     VALUES ($1,$2,'initiated',0)
     ON CONFLICT (provider_call_sid) DO UPDATE
     SET contact_id=COALESCE(call_logs.contact_id, EXCLUDED.contact_id),
         status=CASE
           WHEN call_logs.status = ANY($3::text[]) THEN call_logs.status
           ELSE EXCLUDED.status
         END`,
    [contactId, exotelResponse.callSid, PRESERVED_CALL_STATUSES]
  );
  await reconcileOrphanStatusCallbacks(
    exotelResponse.callSid,
    contactId,
    attemptNumber
  );
  await reconcileOrphanDtmfCallbacks(
    exotelResponse.callSid,
    contactId,
    attemptNumber
  );

  return {
    ok: true,
    contactId,
    providerCallSid: exotelResponse.callSid,
    recipient: maskPhone(recipientPhone),
    status: 'initiated',
  };
}

export async function startCampaignRun(campaignId, { concurrency = 2 } = {}) {
  const configuration = getExotelMode();
  const campaignKey = String(campaignId);
  if (runningCampaigns.has(campaignKey)) {
    return { started: false, reason: 'Campaign is already running in this process.' };
  }

  runningCampaigns.add(campaignKey);
  const requestedConcurrency = Math.floor(Number(concurrency) || 2);
  const batchSize = Math.min(10, Math.max(1, requestedConcurrency));

  (async () => {
    try {
      const campaignResult = await query('SELECT * FROM campaigns WHERE id=$1', [campaignId]);
      const campaign = campaignResult.rows[0];
      if (!campaign) {
        console.warn('[runner:no-campaign]', { campaignId });
        return;
      }

      const maxRetries = Number(campaign.max_retries ?? 1);
      console.info('[runner:start]', {
        campaignId,
        maxRetries,
        batchSize,
        mode: configuration.mode,
      });

      while (true) {
        const current = await query('SELECT status FROM campaigns WHERE id=$1', [campaignId]);
        if (current.rows[0]?.status !== 'running') break;

        await query(
          `UPDATE contacts
           SET call_status='failed',
               last_error=COALESCE(last_error, 'Maximum call attempts exhausted'),
               updated_at=NOW()
           WHERE campaign_id=$1 AND call_status='ready' AND attempts > $2`,
          [campaignId, maxRetries]
        );

        const activeResult = await query(
          "SELECT COUNT(*)::int AS count FROM contacts WHERE campaign_id=$1 AND call_status='dialing'",
          [campaignId]
        );
        const activeCalls = activeResult.rows[0]?.count || 0;
        const availableSlots = batchSize - activeCalls;

        if (availableSlots <= 0) {
          await sleep(RUNNER_POLL_MS);
          continue;
        }

        const batch = await query(
          `SELECT * FROM contacts
           WHERE campaign_id=$1 AND call_status='ready' AND attempts <= $2
           ORDER BY id ASC
           LIMIT $3`,
          [campaignId, maxRetries, availableSlots]
        );

        if (batch.rows.length === 0) {
          if (activeCalls === 0) {
            await query(
              "UPDATE campaigns SET status='completed' WHERE id=$1 AND status='running'",
              [campaignId]
            );
            console.info('[runner:completed]', { campaignId });
            break;
          }
          await sleep(RUNNER_POLL_MS);
          continue;
        }

        await Promise.all(batch.rows.map(async (contact) => {
          try {
            await processContact({ contact, campaign });
          } catch (error) {
            const message = sanitizeProviderMessage(error?.message || error);
            const retryable = error?.retryable === true;
            console.error('[runner:call-error]', {
              campaignId,
              contactId: contact.id,
              retryable,
              error: message,
            });
            await query(
              `UPDATE contacts
               SET call_status=CASE
                     WHEN $3 AND attempts <= $4 THEN 'ready'
                     ELSE 'failed'
                   END,
                   last_error=$2,
                   updated_at=NOW()
               WHERE id=$1 AND call_status='dialing'`,
              [contact.id, message, retryable, maxRetries]
            );
          }
        }));
      }
    } catch (error) {
      console.error('[runner:error]', {
        campaignId,
        error: sanitizeProviderMessage(error?.message || error),
      });
      await query(
        "UPDATE campaigns SET status='paused' WHERE id=$1 AND status='running'",
        [campaignId]
      );
    } finally {
      runningCampaigns.delete(campaignKey);
    }
  })();

  return { started: true, mode: configuration.mode, concurrency: batchSize };
}

export function isCampaignRunningLocally(campaignId) {
  return runningCampaigns.has(String(campaignId));
}
