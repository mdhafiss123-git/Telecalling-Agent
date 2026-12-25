import crypto from 'node:crypto';

export function requireDashboardToken(req, res, next) {
  const expected = String(process.env.DASHBOARD_API_TOKEN || '').trim();
  const authorization = String(req.get('authorization') || '');
  const supplied = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';

  if (expected.length < 32 || /[\r\n]/.test(expected)) {
    return res.status(503).json({ error: 'Dashboard API authentication is not configured' });
  }

  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  if (
    expectedBuffer.length !== suppliedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
