function isExotelRecordingUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return host === 's3.amazonaws.com' ||
    /^s3[.-][a-z0-9-]+\.amazonaws\.com$/.test(host) ||
    /^[a-z0-9.-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host);
}

async function exotelRecordingUrl(callSid) {
  const sid = String(process.env.EXOTEL_SID || '').trim();
  const apiKey = String(process.env.EXOTEL_API_KEY || '').trim();
  const apiToken = String(process.env.EXOTEL_API_TOKEN || '').trim();
  const apiHost = String(process.env.EXOTEL_SUBDOMAIN || process.env.EXOTEL_API_HOST || '').trim();
  if (
    !/^[A-Za-z0-9_-]+$/.test(sid) ||
    !apiKey ||
    !apiToken ||
    !/^[A-Za-z0-9.-]+$/.test(apiHost) ||
    !/^[A-Za-z0-9._-]{1,256}$/.test(callSid)
  ) {
    throw new Error('Exotel recording retrieval is not configured');
  }

  const url = `https://${apiHost}/v1/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(callSid)}.json`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${apiKey}:${apiToken}`).toString('base64')}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Exotel call details request failed (${response.status})`);
  const data = await response.json();
  const recordingUrl = data?.Call?.RecordingUrl;
  if (!isExotelRecordingUrl(recordingUrl)) return null;
  return recordingUrl;
}

async function downloadRecording(recordingUrl) {
  let url = recordingUrl;
  for (let redirects = 0; redirects <= 2; redirects += 1) {
    if (!isExotelRecordingUrl(url)) throw new Error('Exotel returned an unsupported recording host');
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      if (redirects === 2) throw new Error('Exotel recording redirected too many times');
      const location = response.headers.get('location');
      if (!location) throw new Error('Exotel recording redirect has no destination');
      url = new URL(location, url).toString();
      continue;
    }
    if (response.status === 403) {
      await response.body?.cancel();
      return { expired: true };
    }
    if (!response.ok || !response.body) {
      throw new Error(`Exotel recording download failed (${response.status})`);
    }
    const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav'].includes(contentType)) {
      throw new Error('Exotel returned an unsupported recording format');
    }
    return { response, contentType, expired: false };
  }
  return null;
}

export async function fetchExotelRecording(callSid, callbackUrl = null) {
  const recordingUrl = isExotelRecordingUrl(callbackUrl)
    ? callbackUrl
    : await exotelRecordingUrl(callSid);
  if (!recordingUrl) return null;

  let recording = await downloadRecording(recordingUrl);
  if (!recording?.expired) return recording;
  const refreshedUrl = await exotelRecordingUrl(callSid);
  if (!refreshedUrl || refreshedUrl === recordingUrl) {
    throw new Error('Exotel recording URL has expired and could not be refreshed');
  }
  recording = await downloadRecording(refreshedUrl);
  if (recording?.expired) throw new Error('Exotel returned an expired recording URL');
  return recording;
}
