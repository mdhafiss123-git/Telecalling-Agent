import { isIP } from 'node:net';

const PRIVATE_HOSTS = new Set(['localhost', '::1', '[::1]']);

function isPrivateIpv4(host) {
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }
  const [first, second] = octets;
  return first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    first >= 224;
}

export function isPublicHttpsAudioUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;

  const host = url.hostname.toLowerCase();
  const unbracketedHost = host.replace(/^\[|\]$/g, '');
  if (PRIVATE_HOSTS.has(host)) return false;
  if (
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    (isIP(unbracketedHost) === 4 && isPrivateIpv4(unbracketedHost)) ||
    (isIP(unbracketedHost) === 6 && (
      unbracketedHost === '::' ||
      unbracketedHost === '::1' ||
      /^f[cd]/i.test(unbracketedHost) ||
      /^fe[89ab]/i.test(unbracketedHost) ||
      /^ff/i.test(unbracketedHost)
    ))
  ) return false;
  return true;
}

export function isSupportedPlaybackAudioUrl(value) {
  if (!isPublicHttpsAudioUrl(value)) return false;
  const url = new URL(value);
  return /\.(mp3|wav)$/i.test(url.pathname);
}
