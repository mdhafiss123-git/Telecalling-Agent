const COUNTRY_PREFIXES = new Set(['0', '91', '+91', '0091', '+0', '091']);

function cleanToken(token) {
  return String(token || '').replace(/[()\-._]/g, '').trim();
}

function isNumericLike(token) {
  return (cleanToken(token).match(/\d/g) || []).length >= 6;
}

function extractNames(tokens, usedIndexes) {
  const words = tokens
    .filter((_, idx) => !usedIndexes.has(idx))
    .join(' ')
    .replace(/^[\s:,;|/-]+|[\s:,;|/-]+$/g, '')
    .replace(/^(name|contact|customer)\s*[:=#-]?\s*/i, '')
    .replace(/\b(phone|mobile|contact number)\s*[:=#-]?\s*.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words || !/[a-zA-Z]/.test(words)) return null;
  return words.slice(0, 120);
}

export function parseBulkContacts(text) {
  const entries = [];
  const invalid = [];
  const byPhone = new Map();
  let lineCount = 0;

  const lines = String(text || '').split(/[\r\n;]+/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    lineCount += 1;

    const tokens = line.split(/[\s,|/\t]+/).filter(Boolean);
    const used = new Set();
    const phones = [];

    for (let i = 0; i < tokens.length; i += 1) {
      if (used.has(i)) continue;
      const first = cleanToken(tokens[i]);

      if (normalizeIndianPhone(first)) {
        used.add(i);
        phones.push(normalizeIndianPhone(first));
        continue;
      }

      if (COUNTRY_PREFIXES.has(first) || /^\+?0?91$/.test(first)) {
        let joined = first;
        let found = null;
        for (let j = i + 1; j <= Math.min(i + 4, tokens.length - 1); j += 1) {
          joined += cleanToken(tokens[j]);
          const candidate = normalizeIndianPhone(joined);
          if (candidate) {
            found = candidate;
            for (let k = i; k <= j; k += 1) used.add(k);
            break;
          }
        }
        if (found) {
          phones.push(found);
          continue;
        }
      }

      if (isNumericLike(tokens[i])) {
        invalid.push({ input: first || tokens[i], reason: 'Invalid Indian mobile number' });
        used.add(i);
      }
    }

    const name = phones.length === 1 ? extractNames(tokens, used) : null;
    for (const phone of phones) {
      const existing = byPhone.get(phone);
      if (!existing) {
        const entry = { name, phone_e164: phone };
        byPhone.set(phone, entry);
        entries.push(entry);
      } else if (!existing.name && name) {
        existing.name = name;
      }
    }
  }

  return { entries, invalid, lines: lineCount };
}

/**
 * Normalize Indian phone numbers to E.164 (+91XXXXXXXXXX).
 * Accepts inputs like: 9876543210, 09876543210, +919876543210, 91-98765-43210
 */
export function normalizeIndianPhone(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;

  const compact = raw.replace(/[\s().-]/g, '');
  let digits = compact;

  if (compact.startsWith('+91')) {
    digits = compact.slice(3);
  } else if (compact.startsWith('0091') && compact.length === 14) {
    digits = digits.slice(4);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (digits.length !== 10) return null;
  if (!/^[6-9]\d{9}$/.test(digits)) return null;

  return `+91${digits}`;
}

export function isValidE164Indian(phone) {
  return typeof phone === 'string' && /^\+91[6-9]\d{9}$/.test(phone);
}

export function extractPhoneFields(row) {
  const entries = Object.entries(row || {});
  const lowered = entries.map(([k, v]) => [String(k).trim().toLowerCase(), v]);
  const get = (...keys) => {
    for (const key of keys) {
      const found = lowered.find(([k]) => k === key);
      if (found && found[1] !== undefined && found[1] !== null && String(found[1]).trim() !== '') {
        return found[1];
      }
    }
    for (const key of keys) {
      const found = lowered.find(([k]) => k.includes(key));
      if (found && found[1] !== undefined && found[1] !== null && String(found[1]).trim() !== '') {
        return found[1];
      }
    }
    return null;
  };

  const name = get('name', 'contact name', 'full name', 'customer name');
  const phone = get('phone', 'phone number', 'mobile', 'mobile number', 'contact', 'contact number', 'phone_e164');
  return {
    name: name ? String(name).trim() : null,
    phoneRaw: phone !== null ? String(phone).trim() : null,
  };
}
