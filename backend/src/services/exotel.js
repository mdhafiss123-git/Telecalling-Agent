import { isValidE164Indian } from '../utils/phone.js';

const WEBHOOK_TOKEN_MIN_LENGTH = 32;

export class ExotelConfigurationError extends Error {
  constructor(errors) {
    super(errors.join('; '));
    this.name = 'ExotelConfigurationError';
    this.errors = errors;
  }
}

export class ExotelCallError extends Error {
  constructor(message, { ambiguous = false } = {}) {
    super(message);
    this.name = 'ExotelCallError';
    this.ambiguous = ambiguous;
    this.retryable = false;
  }
}

function canonicalPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length > 10 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function validCallerId(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^[+\d][\d\s().-]*$/.test(value) && digits.length >= 8 && digits.length <= 15;
}

function validApiHost(value) {
  const labels = value.split('.');
  return labels.length >= 2 &&
    labels.every((label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)
    );
}

function getFlowUrl(sid, appId, explicitUrl, errors) {
  const expected = appId
    ? `http://my.exotel.com/${encodeURIComponent(sid)}/exoml/start_voice/${encodeURIComponent(appId)}`
    : null;

  if (explicitUrl) {
    let url;
    try {
      url = new URL(explicitUrl);
    } catch {
      errors.push('EXOTEL_FLOW_URL must be a valid Exotel flow URL');
      return null;
    }

    const pathMatch = url.pathname.match(/^\/([^/]+)\/exoml\/start_voice\/([A-Za-z0-9_-]+)$/);
    let flowAccountSid;
    try {
      flowAccountSid = pathMatch ? decodeURIComponent(pathMatch[1]) : null;
    } catch {
      flowAccountSid = null;
    }
    if (
      url.protocol !== 'http:' ||
      url.hostname !== 'my.exotel.com' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !pathMatch ||
      flowAccountSid !== sid
    ) {
      errors.push('EXOTEL_FLOW_URL must use http://my.exotel.com/{EXOTEL_SID}/exoml/start_voice/{app_id}');
      return null;
    }

    if (appId && explicitUrl !== expected) {
      errors.push('EXOTEL_APP_ID and EXOTEL_FLOW_URL refer to different Exotel flows');
      return null;
    }
    return explicitUrl;
  }

  if (!appId) {
    errors.push('Set EXOTEL_APP_ID or EXOTEL_FLOW_URL for the Exotel call flow');
    return null;
  }

  if (!/^[A-Za-z0-9_-]+$/.test(appId)) {
    errors.push('EXOTEL_APP_ID contains invalid characters');
    return null;
  }

  return expected;
}

export function validateExotelConfig(env = process.env) {
  const devSimulation = env.EXOTEL_DEV_MODE === 'true' && env.NODE_ENV === 'development';
  if (devSimulation) return { mode: 'simulation', config: null, errors: [] };

  const sid = String(env.EXOTEL_SID || '').trim();
  const apiKey = String(env.EXOTEL_API_KEY || '').trim();
  const apiToken = String(env.EXOTEL_API_TOKEN || '').trim();
  const apiHost = String(env.EXOTEL_SUBDOMAIN || env.EXOTEL_API_HOST || '').trim();
  const phoneNumber = String(env.EXOTEL_PHONE_NUMBER || env.EXOPHONE || '').trim();
  const callerId = String(env.EXOTEL_CALLER_ID || phoneNumber).trim();
  const appId = String(env.EXOTEL_APP_ID || '').trim();
  const explicitFlowUrl = String(env.EXOTEL_FLOW_URL || '').trim();
  const publicBaseUrl = String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const webhookToken = String(env.EXOTEL_WEBHOOK_TOKEN || '').trim();
  const errors = [];

  if (!sid) errors.push('EXOTEL_SID is required');
  else if (!/^[A-Za-z0-9_-]+$/.test(sid)) errors.push('EXOTEL_SID contains invalid characters');
  if (!apiKey) errors.push('EXOTEL_API_KEY is required');
  if (!apiToken) errors.push('EXOTEL_API_TOKEN is required');
  if (!apiHost) errors.push('EXOTEL_SUBDOMAIN is required; set the API host assigned to your Exotel account');
  else if (!validApiHost(apiHost)) errors.push('EXOTEL_SUBDOMAIN must be a valid hostname without a scheme or path');

  if (env.EXOTEL_CALLER_ID && phoneNumber && canonicalPhone(env.EXOTEL_CALLER_ID) !== canonicalPhone(phoneNumber)) {
    errors.push('EXOTEL_CALLER_ID conflicts with EXOTEL_PHONE_NUMBER; configure the same assigned Exotel virtual number');
  }
  if (!callerId) errors.push('Set EXOTEL_CALLER_ID or EXOTEL_PHONE_NUMBER to your assigned Exotel virtual number');
  else if (!validCallerId(callerId)) errors.push('The configured Exotel virtual number is invalid');

  const flowUrl = getFlowUrl(sid, appId, explicitFlowUrl, errors);

  let callbackBase;
  try {
    callbackBase = new URL(publicBaseUrl);
    if (callbackBase.protocol !== 'https:' || callbackBase.username || callbackBase.password || callbackBase.search || callbackBase.hash) {
      errors.push('PUBLIC_BASE_URL must be an HTTPS origin or base path without credentials, query, or fragment');
    }
  } catch {
    errors.push('PUBLIC_BASE_URL must be a valid HTTPS URL');
  }

  if (webhookToken.length < WEBHOOK_TOKEN_MIN_LENGTH || /[\r\n]/.test(webhookToken)) {
    errors.push(`EXOTEL_WEBHOOK_TOKEN must be a single-line secret of at least ${WEBHOOK_TOKEN_MIN_LENGTH} characters`);
  }

  if (errors.length) return { mode: 'exotel', config: null, errors };

  const callbackUrl = new URL(`${publicBaseUrl}/api/webhooks/exotel/status`);
  callbackUrl.searchParams.set('token', webhookToken);

  return {
    mode: 'exotel',
    errors: [],
    config: {
      sid,
      apiKey,
      apiToken,
      apiHost,
      callerId,
      appId,
      flowUrl,
      callbackUrl: callbackUrl.toString(),
    },
  };
}

export function buildExotelCallRequest({
  config,
  recipientPhone,
  contactId,
  campaign,
  runId,
  attemptNumber,
}) {
  if (!isValidE164Indian(recipientPhone)) {
    throw new ExotelCallError('Recipient phone number must be a valid Indian E.164 mobile number');
  }

  const params = new URLSearchParams();
  params.set('From', recipientPhone);
  params.set('CallerId', config.callerId);
  params.set('Url', config.flowUrl);
  params.set('StatusCallback', config.callbackUrl);
  params.set('StatusCallbackContentType', 'application/json');
  params.set('CustomField', JSON.stringify({
    contact_id: contactId,
    campaign_id: campaign?.id ?? null,
    run_id: runId,
    attempt_number: attemptNumber,
    pitch_mode: campaign?.pitch_mode ?? null,
    pitch_text: campaign?.pitch_text ?? null,
    pitch_audio_url: campaign?.pitch_audio_url ?? null,
  }));

  return {
    url: `https://${config.apiHost}/v1/Accounts/${encodeURIComponent(config.sid)}/Calls/connect`,
    body: params.toString(),
  };
}

export function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '[invalid]';
}

export function sanitizeProviderMessage(value, secrets = []) {
  let message = String(value || 'Unknown provider error')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[redacted-number]')
    .replace(/(?:api[_ -]?(?:key|token)|authorization|password)\s*[:=]\s*[^\s,;]+/ig, '[redacted-credential]')
    .slice(0, 1000);
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join('[redacted-credential]');
  }
  return message.slice(0, 300);
}

export async function requestExotelCall({
  config,
  request,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  let responseBody;
  try {
    response = await fetchImpl(request.url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.apiKey}:${config.apiToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: request.body,
      signal: controller.signal,
    });
    responseBody = await response.text();
  } catch (error) {
    throw new ExotelCallError(
      controller.signal.aborted
        ? 'Exotel request timed out; provider outcome is unknown and the call was not retried'
        : 'Exotel request failed before a response; provider outcome is unknown and the call was not retried',
      { ambiguous: true }
    );
  } finally {
    clearTimeout(timeout);
  }

  let parsed;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    parsed = {};
  }

  const callSid = parsed?.Call?.Sid || parsed?.CallSid || parsed?.Sid || null;
  const providerMessage = sanitizeProviderMessage(
    parsed?.RestException?.Message || parsed?.message || responseBody || `HTTP ${response.status}`,
    [config.apiKey, config.apiToken]
  );
  console.info('[exotel:response]', {
    httpStatus: response.status,
    hasCallSid: Boolean(callSid),
    providerStatus: parsed?.Call?.Status || parsed?.Status || null,
    error: response.ok ? null : providerMessage,
  });

  if (!response.ok) {
    throw new ExotelCallError(
      `Exotel rejected the call request (${response.status}): ${providerMessage}`,
      { ambiguous: response.status >= 500 }
    );
  }

  if (!callSid) {
    throw new ExotelCallError(
      'Exotel accepted the request without returning a Call SID; provider outcome is unknown and the call was not retried',
      { ambiguous: true }
    );
  }

  return { callSid, raw: parsed };
}
