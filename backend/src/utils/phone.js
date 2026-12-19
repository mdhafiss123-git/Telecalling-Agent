/**
 * Normalize Indian phone numbers to E.164 (+91XXXXXXXXXX).
 * Accepts inputs like: 9876543210, 09876543210, +919876543210, 91-98765-43210
 */
export function normalizeIndianPhone(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // Keep leading + for detection, strip other non-digits
  const hasPlus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');

  // Handle common Indian formats
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // If it was +91XXXXXXXXXX, digits is 91XXXXXXXXXX here
  if (hasPlus && digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  }

  if (digits.length !== 10) return null;
  if (!/^[6-9]\d{9}$/.test(digits)) return null;

  return +91;
}

export function isValidE164Indian(phone) {
  return typeof phone === 'string' && /^\+91[6-9]\d{9}$/.test(phone);
}

export function extractPhoneFields(row) {
  // Support common column names from CSV/XLSX exports.
  const entries = Object.entries(row || {});
  const lowered = entries.map(([k, v]) => [String(k).trim().toLowerCase(), v]);
  const get = (...keys) => {
    for (const key of keys) {
      const found = lowered.find(([k]) => k === key);
      if (found && found[1] !== undefined && found[1] !== null && String(found[1]).trim() !== '') {
        return found[1];
      }
    }
    // fuzzy contains match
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
