// api/admin-auth.js — تسجيل دخول الأدمن
import { setCorsHeaders, safeError, isRateLimited, adminPasswordMatches, createAdminToken, ADMIN_SESSION_TTL_SECONDS } from './_auth.js';

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  // Rate limit: 5 login attempts per IP per 15 minutes
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  if (isRateLimited(`admin-login:${ip}`, 5, 15 * 60 * 1000)) {
    return res.status(429).json({ success: false, error: 'محاولات دخول كثيرة. حاول بعد 15 دقيقة.' });
  }

  try {
    const { password } = req.body || {};
    const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.APIADMIN_PASSWORD;

    if (!ADMIN_PASSWORD) {
      return res.status(500).json({ success: false, error: 'ADMIN_PASSWORD not configured' });
    }

    if (!adminPasswordMatches(password)) {
      return res.status(401).json({ success: false, error: 'كلمة المرور غير صحيحة' });
    }

    const token = createAdminToken();
    if (!token) {
      return res.status(500).json({ success: false, error: 'ADMIN_PASSWORD not configured' });
    }

    return res.status(200).json({
      success: true,
      token,
      token_type: 'Bearer',
      expires_in: ADMIN_SESSION_TTL_SECONDS,
    });

  } catch (err) {
    console.error('[API /admin-auth]', err);
    return res.status(500).json({ success: false, error: safeError(err) });
  }
}
