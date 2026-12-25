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

  const isWav = type.signature === 'wav' && validExotelWav(file.buffer);
  const isMp3 = type.signature === 'mp3' && validExotelMp3(file.buffer);
  if (!isWav && !isMp3) {
    const error = new Error('Audio must be Exotel-compatible 8 kHz mono MP3 or 16-bit PCM WAV');
    error.status = 400;
    throw error;
  }

  return { ...type, contentType: type.signature === 'mp3' ? 'audio/mpeg' : 'audio/wav' };
}

function validExotelWav(buffer) {
  if (
    buffer.length < 44 ||
    buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buffer.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) return false;

  let offset = 12;
  let validFormat = false;
  let hasAudioData = false;
  while (offset + 8 <= buffer.length) {
    const chunkName = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkStart + chunkSize > buffer.length) return false;
    if (chunkName === 'fmt ' && chunkSize >= 16) {
      validFormat = buffer.readUInt16LE(chunkStart) === 1 &&
        buffer.readUInt16LE(chunkStart + 2) === 1 &&
        buffer.readUInt32LE(chunkStart + 4) === 8000 &&
        buffer.readUInt16LE(chunkStart + 14) === 16;
    }
    if (chunkName === 'data' && chunkSize > 0) hasAudioData = true;
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }
  return validFormat && hasAudioData;
}

function validExotelMp3(buffer) {
  let offset = 0;
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3' && buffer.length >= 10) {
    const tagSize = ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    offset = Math.min(buffer.length, 10 + tagSize);
  }

  const scanEnd = Math.min(buffer.length - 3, offset + 64 * 1024);
  const mpeg1Bitrates = {
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  };
  const lowerMpegBitrates = {
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  };
  for (; offset < scanEnd; offset += 1) {
    const header = buffer.readUInt32BE(offset);
    const version = (header >>> 19) & 0x3;
    const layer = (header >>> 17) & 0x3;
    const bitrateIndex = (header >>> 12) & 0xf;
    const sampleRateIndex = (header >>> 10) & 0x3;
    const channelMode = (header >>> 6) & 0x3;
    if (
      ((header >>> 21) & 0x7ff) !== 0x7ff ||
      version === 1 ||
      layer === 0 ||
      bitrateIndex === 0 ||
      bitrateIndex === 0xf ||
      sampleRateIndex === 0x3
    ) continue;

    const baseRates = version === 3 ? [44100, 48000, 32000] :
      version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
    if (baseRates[sampleRateIndex] !== 8000 || channelMode !== 3) continue;

    const bitrateTable = version === 3 ? mpeg1Bitrates : lowerMpegBitrates;
    const bitrate = bitrateTable[4 - layer][bitrateIndex] * 1000;
    const padding = (header >>> 9) & 1;
    const coefficient = layer === 3 ? (version === 3 ? 12 : 12) :
      (version === 3 || layer === 2 ? 144 : 72);
    const frameLength = Math.floor(coefficient * bitrate / baseRates[sampleRateIndex] + padding) *
      (layer === 3 ? 4 : 1);
    if (buffer.length - offset >= frameLength) return true;
  }
  return false;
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
