import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeIndianPhone, parseBulkContacts } from '../src/utils/phone.js';

test('normalizes valid Indian numbers and rejects non-mobile values', () => {
  assert.equal(normalizeIndianPhone('09876543210'), '+919876543210');
  assert.equal(normalizeIndianPhone('+91 98765-43210'), '+919876543210');
  assert.equal(normalizeIndianPhone('1234567890'), null);
});

test('bulk parser counts invalid and duplicate pasted contacts', () => {
  const parsed = parseBulkContacts('9876543210\n+91-98765-43210; 8123456789, 1234567890');

  assert.deepEqual(parsed.entries, [
    { name: null, phone_e164: '+919876543210' },
    { name: null, phone_e164: '+918123456789' },
  ]);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.invalid.length, 1);
});
