// api/_first-order.js — خصم أول طلب (10%) يُحسب على السيرفر فقط
//
// القاعدة: العميل الذي لا يوجد له أي طلب سابق (غير ملغي) على نفس رقم الهاتف
// يحصل على 10% خصم تلقائي على المجموع الفرعي، بدون كتابة أي كود.
// لا يجتمع مع كود خصم يدوي: لو استخدم كود، الكود هو الذي يُطبّق.
//
// يُستخدم من api/_checkout.js (حساب الطلب) ومن /api/first-order (معاينة في صفحة الدفع).

import { createClient } from '@supabase/supabase-js';
import { setCorsHeaders } from './_auth.js';

export const FIRST_ORDER_PERCENT = 10;

// حالات الطلب التي لا تُحتسب كطلب سابق
const NON_BLOCKING_STATUSES = new Set(['cancelled', 'canceled', 'rejected', 'ملغي', 'مرفوض']);

// توحيد رقم الهاتف المصري: 01012345678 / +201012345678 / 00201012345678 / 201012345678
export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0020')) digits = digits.slice(4);
  else if (digits.startsWith('20') && digits.length >= 12) digits = digits.slice(2);
  if (!digits.startsWith('0') && digits.length === 10) digits = '0' + digits;
  return digits.slice(-11);
}

// هل هذا أول طلب لهذا الرقم؟
export async function isFirstOrderPhone(supabase, rawPhone) {
  const phone = normalizePhone(rawPhone);
  // رقم غير مكتمل: لا نمنح الخصم، والأفضل ألا نمنعه أيضاً — نعتبره ليس أول طلب
  if (phone.length < 9) return false;

  const tail = phone.slice(-9);
  const { data, error } = await supabase
    .from('orders')
    .select('phone, status')
    .ilike('phone', `%${tail}`)
    .limit(200);
  if (error) throw error;

  const previous = (data || []).filter(row => {
    const status = String(row.status || '').trim().toLowerCase();
    if (NON_BLOCKING_STATUSES.has(status)) return false;
    return normalizePhone(row.phone).slice(-9) === tail;
  });

  return previous.length === 0;
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const body = req.body || {};
  const rawPhone = req.query?.phone || body.phone || '';

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.APISUPABASE_SERVICE_ROLE_KEY
    );
    const eligible = await isFirstOrderPhone(supabase, rawPhone);
    return res.status(200).json({
      success: true,
      eligible,
      percent: FIRST_ORDER_PERCENT,
      phone_normalized: normalizePhone(rawPhone),
    });
  } catch (err) {
    console.error('[API /first-order]', err);
    // لا نُسقط صفحة الدفع بسبب هذا الفحص: نرجع غير مؤهل ويُحسب الخصم على السيرفر وقت الطلب
    return res.status(200).json({ success: false, eligible: false, percent: FIRST_ORDER_PERCENT });
  }
}
