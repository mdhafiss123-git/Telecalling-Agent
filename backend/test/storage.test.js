import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAudioUpload } from '../src/services/storage.js';

function wav({ sampleRate = 8000, channels = 1, bitDepth = 16 } = {}) {
  const buffer = Buffer.alloc(45);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(37, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bitDepth / 8, 28);
  buffer.writeUInt16LE(channels * bitDepth / 8, 32);
  buffer.writeUInt16LE(bitDepth, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(1, 40);
  return buffer;
}

test('accepts supported MP3 and WAV uploads by MIME type and file signature', () => {
  const mp3 = Buffer.alloc(100);
  mp3.set([0xff, 0xe2, 0x18, 0xc3]);
  const validWav = wav();

  assert.equal(validateAudioUpload({ buffer: mp3, size: mp3.length, mimetype: 'audio/mpeg' }).extension, 'mp3');
  assert.equal(validateAudioUpload({ buffer: validWav, size: validWav.length, mimetype: 'audio/wav' }).extension, 'wav');
  assert.throws(
    () => validateAudioUpload({
      buffer: wav({ sampleRate: 16000 }),
      size: wav({ sampleRate: 16000 }).length,
      mimetype: 'audio/wav',
    }),
    /8 kHz mono MP3 or 16-bit PCM WAV/
  );
});

test('rejects a mismatched or unsupported audio upload', () => {
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.from('not audio'), size: 9, mimetype: 'audio/mpeg' }),
    /8 kHz mono MP3 or 16-bit PCM WAV/
  );
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.from('ID3'), size: 3, mimetype: 'audio/ogg' }),
    /Only MP3 and WAV/
  );
});
