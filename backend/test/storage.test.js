import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAudioUpload } from '../src/services/storage.js';

test('accepts supported MP3 and WAV uploads by MIME type and file signature', () => {
  const mp3 = Buffer.from('ID3audio');
  const wav = Buffer.alloc(12);
  wav.write('RIFF', 0, 'ascii');
  wav.write('WAVE', 8, 'ascii');

  assert.equal(validateAudioUpload({ buffer: mp3, size: mp3.length, mimetype: 'audio/mpeg' }).extension, 'mp3');
  assert.equal(validateAudioUpload({ buffer: wav, size: wav.length, mimetype: 'audio/wav' }).extension, 'wav');
});

test('rejects a mismatched or unsupported audio upload', () => {
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.from('not audio'), size: 9, mimetype: 'audio/mpeg' }),
    /content does not match/
  );
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.from('ID3'), size: 3, mimetype: 'audio/ogg' }),
    /Only MP3 and WAV/
  );
});
