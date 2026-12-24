import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ExotelCallError,
  buildExotelCallRequest,
  requestExotelCall,
  validateExotelConfig,
} from '../src/services/exotel.js';

const validEnvironment = {
  EXOTEL_SID: 'test-account',
  EXOTEL_API_KEY: 'test-api-key',
  EXOTEL_API_TOKEN: 'test-api-token',
  EXOTEL_SUBDOMAIN: 'api.in.exotel.com',
  EXOTEL_CALLER_ID: '08012345678',
  EXOTEL_APP_ID: 'test-flow',
  PUBLIC_BASE_URL: 'https://telecalling.example.com',
  EXOTEL_WEBHOOK_TOKEN: 'test-webhook-token-with-more-than-32-chars',
};

function validConfig() {
  const result = validateExotelConfig(validEnvironment);
  assert.deepEqual(result.errors, []);
  return result.config;
}

function response(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => typeof data === 'string' ? data : JSON.stringify(data),
  };
}

test('validates required Exotel credentials and reports missing flow setup', () => {
  const missingEnvironment = validateExotelConfig({});
  assert.ok(missingEnvironment.errors.includes('EXOTEL_SID is required'));
  assert.ok(missingEnvironment.errors.includes('EXOTEL_API_KEY is required'));
  assert.ok(missingEnvironment.errors.includes('EXOTEL_API_TOKEN is required'));
  assert.ok(missingEnvironment.errors.includes('Set EXOTEL_APP_ID or EXOTEL_FLOW_URL for the Exotel call flow'));

  const missingFlow = validateExotelConfig({
    ...validEnvironment,
    EXOTEL_APP_ID: '',
    EXOTEL_FLOW_URL: '',
  });
  assert.ok(missingFlow.errors.some((error) => error.includes('EXOTEL_APP_ID or EXOTEL_FLOW_URL')));
});

test('rejects conflicting caller ID values and only enables explicit non-production simulation', () => {
  const conflict = validateExotelConfig({
    ...validEnvironment,
    EXOTEL_PHONE_NUMBER: '08087654321',
  });
  assert.ok(conflict.errors.some((error) => error.includes('conflicts with EXOTEL_PHONE_NUMBER')));
  assert.equal(validateExotelConfig({ EXOTEL_DEV_MODE: 'true', NODE_ENV: 'development' }).mode, 'simulation');
  assert.notEqual(validateExotelConfig({ EXOTEL_DEV_MODE: 'true', NODE_ENV: 'production' }).mode, 'simulation');
});

test('builds Exotel Connect Flow request with a strict E.164 recipient', () => {
  const config = validConfig();
  const request = buildExotelCallRequest({
    config,
    recipientPhone: '+919876543210',
    contactId: 7,
    campaign: {
      id: 3,
      pitch_mode: 'tts',
      pitch_text: 'Hello',
      pitch_audio_url: null,
    },
    runId: 'run-1',
    attemptNumber: 1,
  });
  const params = new URLSearchParams(request.body);
  const customField = JSON.parse(params.get('CustomField'));

  assert.equal(request.url, 'https://api.in.exotel.com/v1/Accounts/test-account/Calls/connect');
  assert.equal(params.get('From'), '+919876543210');
  assert.equal(params.get('CallerId'), '08012345678');
  assert.equal(params.get('To'), null);
  assert.equal(params.get('Url'), 'http://my.exotel.com/test-account/exoml/start_voice/test-flow');
  assert.match(params.get('StatusCallback'), /^https:\/\/telecalling\.example\.com\/api\/webhooks\/exotel\/status\?token=/);
  assert.equal(params.has('StatusCallbackEvents'), false);
  assert.deepEqual(customField, {
    contact_id: 7,
    campaign_id: 3,
    run_id: 'run-1',
    attempt_number: 1,
    pitch_mode: 'tts',
    pitch_text: 'Hello',
    pitch_audio_url: null,
  });
});

test('rejects invalid Indian mobile numbers before request creation', () => {
  assert.throws(
    () => buildExotelCallRequest({
      config: validConfig(),
      recipientPhone: '+911234567890',
      contactId: 1,
      campaign: { id: 1 },
    }),
    /valid Indian E\.164 mobile number/
  );
});

test('accepts a provider response with a Call SID', async () => {
  let fetchCalls = 0;
  const result = await requestExotelCall({
    config: validConfig(),
    request: { url: 'https://api.in.exotel.com/test', body: 'From=%2B919876543210' },
    fetchImpl: async (url, options) => {
      fetchCalls += 1;
      assert.equal(url, 'https://api.in.exotel.com/test');
      assert.equal(options.method, 'POST');
      assert.match(options.headers.Authorization, /^Basic /);
      return response(201, { Call: { Sid: 'provider-sid-1', Status: 'queued' } });
    },
  });

  assert.equal(fetchCalls, 1);
  assert.equal(result.callSid, 'provider-sid-1');
});

test('reports provider API errors without retrying the request', async () => {
  let fetchCalls = 0;
  await assert.rejects(
    requestExotelCall({
      config: validConfig(),
      request: { url: 'https://api.in.exotel.com/test', body: '' },
      fetchImpl: async () => {
        fetchCalls += 1;
        return response(400, { RestException: { Message: 'Invalid caller configuration' } });
      },
    }),
    (error) => error instanceof ExotelCallError && /Exotel rejected the call request \(400\)/.test(error.message)
  );
  assert.equal(fetchCalls, 1);
});

test('does not fabricate a Call SID when Exotel omits one', async () => {
  await assert.rejects(
    requestExotelCall({
      config: validConfig(),
      request: { url: 'https://api.in.exotel.com/test', body: '' },
      fetchImpl: async () => response(200, { Call: { Status: 'queued' } }),
    }),
    (error) => error instanceof ExotelCallError && error.ambiguous && /without returning a Call SID/.test(error.message)
  );
});
