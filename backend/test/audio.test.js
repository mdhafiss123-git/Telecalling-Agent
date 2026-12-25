import assert from 'node:assert/strict';
import test from 'node:test';
import { isSupportedPlaybackAudioUrl } from '../src/utils/audio.js';

test('accepts public HTTPS MP3 and WAV URLs only', () => {
  assert.equal(isSupportedPlaybackAudioUrl('https://cdn.example.com/pitch.mp3'), true);
  assert.equal(isSupportedPlaybackAudioUrl('https://cdn.example.com/pitch.wav?version=2'), true);
  assert.equal(isSupportedPlaybackAudioUrl('http://cdn.example.com/pitch.wav'), false);
  assert.equal(isSupportedPlaybackAudioUrl('https://user:pass@cdn.example.com/pitch.wav'), false);
  assert.equal(isSupportedPlaybackAudioUrl('https://127.0.0.1/pitch.wav'), false);
  assert.equal(isSupportedPlaybackAudioUrl('https://[fd00::1]/pitch.wav'), false);
  assert.equal(isSupportedPlaybackAudioUrl('https://cdn.example.com/pitch.ogg'), false);
});
