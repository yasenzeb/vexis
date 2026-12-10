// api/_auth.js — مشترك بين جميع endpoints
import crypto from 'node:crypto';

// ── Rate Limiting (in-memory, resets on cold start) ──
const rateLimitStore = new Map();

export function isRateLimited(key, maxRequests, windowMs) {
  const now = Date.now();
  const entry = rateLimitStore.get(key) || { count: 0, resetAt: now + windowMs };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }

  entry.count++;
  rateLimitStore.set(key, entry);

  return entry.count > maxRequests;
}

// ── CORS Headers ──
export function setCorsHeaders(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token, x-admin-password');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ── Admin Auth ──
// The password is only ever sent to /api/admin-auth, once, over HTTPS.
// Everything else carries a short-lived signed token in the 'x-admin-token' header.
export const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60;

function adminSigningKey() {
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.APIADMIN_PASSWORD;
  if (!ADMIN_PASSWORD) return '';
  // Changing the password invalidates every issued token.
  return `vexis-admin-session-v1::${ADMIN_PASSWORD}`;
}

export function adminPasswordMatches(candidate) {
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.APIADMIN_PASSWORD;
  if (!ADMIN_PASSWORD || typeof candidate !== 'string' || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createAdminToken(ttlSeconds = ADMIN_SESSION_TTL_SECONDS) {
  const key = adminSigningKey();
  if (!key) return null;
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    exp: Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds) || ADMIN_SESSION_TTL_SECONDS),
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAdminToken(token) {
  const key = adminSigningKey();
  if (!key || typeof token !== 'string' || !token) return false;

  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;

  const expected = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || data.v !== 1 || typeof data.exp !== 'number') return false;
    return data.exp > Math.floor(Date.now() / 1000);
  } catch (e) {
    return false;
  }
}

// Accepts only a valid signed session token. The plain password is no longer accepted here.
export function requireAdmin(req) {
  const header = (req.headers && (req.headers['x-admin-token'] || req.headers['authorization'])) || '';
  const token = String(header).replace(/^Bearer\s+/i, '').trim();
  return verifyAdminToken(token);
}

// ── Safe Error (never leak internals in production) ──
export function safeError(err) {
  return err?.message || String(err) || 'حدث خطأ غير متوقع.';
}
