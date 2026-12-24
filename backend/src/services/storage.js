import { randomUUID } from 'node:crypto';

const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const ALLOWED_AUDIO = new Map([
  ['audio/mpeg', { extension: 'mp3', signature: 'mp3' }],
  ['audio/mp3', { extension: 'mp3', signature: 'mp3' }],
  ['audio/wav', { extension: 'wav', signature: 'wav' }],
  ['audio/x-wav', { extension: 'wav', signature: 'wav' }],
]);

export class StorageConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StorageConfigurationError';
  }
}

function getStorageConfig() {
  const projectUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const bucket = String(process.env.SUPABASE_AUDIO_BUCKET || 'campaign-audio').trim();

  if (!projectUrl || !serviceKey) {
    throw new StorageConfigurationError(
      'Campaign audio uploads require SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'
    );
  }

  let url;
  try {
    url = new URL(projectUrl);
  } catch {
    throw new StorageConfigurationError('SUPABASE_URL must be a valid HTTPS URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[A-Za-z0-9_-]+$/.test(bucket)
  ) {
    throw new StorageConfigurationError('Invalid Supabase Storage configuration');
  }

  return { projectUrl: url.origin, serviceKey, bucket };
}

export function validateAudioUpload(file) {
  if (!file?.buffer || !file.size) {
    const error = new Error('Audio file is required');
    error.status = 400;
    throw error;
  }
  if (file.size > MAX_AUDIO_BYTES) {
    const error = new Error('Audio file must be 5 MB or smaller');
    error.status = 400;
    throw error;
  }
  const type = ALLOWED_AUDIO.get(String(file.mimetype || '').toLowerCase());
  if (!type) {
    const error = new Error('Only MP3 and WAV audio files are supported');
    error.status = 400;
    throw error;
  }

  const isWav = type.signature === 'wav' &&
    file.buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    file.buffer.subarray(8, 12).toString('ascii') === 'WAVE';
  const isMp3 = type.signature === 'mp3' &&
    (
      file.buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
      (file.buffer[0] === 0xff && (file.buffer[1] & 0xe0) === 0xe0)
    );
  if (!isWav && !isMp3) {
    const error = new Error('The audio file content does not match an MP3 or WAV file');
    error.status = 400;
    throw error;
  }

  return { ...type, contentType: type.signature === 'mp3' ? 'audio/mpeg' : 'audio/wav' };
}

function storagePathUrl(config, action, objectPath = '') {
  const encodedBucket = encodeURIComponent(config.bucket);
  const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
  const suffix = encodedPath ? `/${encodedPath}` : '';
  const actionPath = action ? `${action}/` : '';
  return `${config.projectUrl}/storage/v1/object/${actionPath}${encodedBucket}${suffix}`;
}

async function storageFetch(url, options, context) {
  const response = await fetch(url, {
    ...options,
    headers: {
      apikey: context.serviceKey,
      Authorization: `Bearer ${context.serviceKey}`,
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    const message = (await response.text()).replace(/[\r\n]/g, ' ').slice(0, 200);
    throw new Error(`Supabase Storage request failed (${response.status}): ${message}`);
  }
  return response;
}

export async function uploadCampaignAudio(file) {
  const audio = validateAudioUpload(file);
  const config = getStorageConfig();
  const objectPath = `campaign-pitches/${randomUUID()}.${audio.extension}`;
  await storageFetch(
    storagePathUrl(config, '', objectPath),
    {
      method: 'POST',
      headers: {
        'Content-Type': audio.contentType,
        'x-upsert': 'false',
      },
      body: file.buffer,
      signal: AbortSignal.timeout(15000),
    },
    config
  );
  return { objectPath, contentType: audio.contentType };
}

export async function createCampaignAudioSignedUrl(objectPath, expiresIn = 60 * 60) {
  const config = getStorageConfig();
  const response = await storageFetch(
    storagePathUrl(config, 'sign', objectPath),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn }),
      signal: AbortSignal.timeout(10000),
    },
    config
  );
  const data = await response.json();
  const signedUrl = data.signedURL || data.signedUrl;
  if (typeof signedUrl !== 'string') throw new Error('Supabase Storage returned no signed audio URL');
  return new URL(signedUrl, config.projectUrl).toString();
}

export async function deleteCampaignAudio(objectPath) {
  if (!objectPath) return;
  const config = getStorageConfig();
  const encodedBucket = encodeURIComponent(config.bucket);
  const response = await storageFetch(
    `${config.projectUrl}/storage/v1/object/${encodedBucket}`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [objectPath] }),
      signal: AbortSignal.timeout(10000),
    },
    config
  );
  return response;
}

export const MAX_CAMPAIGN_AUDIO_BYTES = MAX_AUDIO_BYTES;
