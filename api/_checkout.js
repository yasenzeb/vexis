// api/_checkout.js — إنشاء طلب جديد
import { createClient } from '@supabase/supabase-js';
import { setCorsHeaders, isRateLimited, safeError } from './_auth.js';
import { FIRST_ORDER_PERCENT, isFirstOrderPhone } from './_first-order.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.APISUPABASE_SERVICE_ROLE_KEY
);

const GOV_NAMES = {
  cairo: 'القاهرة',
  giza: 'الجيزة',
  alex: 'الإسكندرية',
  qalyubia: 'القليوبية',
  monufia: 'المنوفية',
  gharbia: 'الغربية',
  dakahlia: 'الدقهلية',
  sharqia: 'الشرقية',
  kafr_el_sheikh: 'كفر الشيخ',
  damietta: 'دمياط',
  beheira: 'البحيرة',
  ismailia: 'الإسماعيلية',
  port_said: 'بورسعيد',
  suez: 'السويس',
  fayoum: 'الفيوم',
  beni_suef: 'بني سويف',
  minya: 'المنيا',
  asyut: 'أسيوط',
  sohag: 'سوهاج',
  qena: 'قنا',
  luxor: 'الأقصر',
  aswan: 'أسوان',
  north_sinai: 'شمال سيناء',
  south_sinai: 'جنوب سيناء',
  red_sea: 'البحر الأحمر',
  matrouh: 'مطروح',
  new_valley: 'الوادي الجديد'
};

// ── Shipping (server-side; must mirror updateShipping() in checkout.html) ──
const SHIPPING_BY_GOV = {
  cairo: 75, giza: 75,
  alex: 85, qalyubia: 85, monufia: 85, gharbia: 85, dakahlia: 85, sharqia: 85, kafr_el_sheikh: 85, damietta: 85, beheira: 85, ismailia: 85, port_said: 85, suez: 85,
  fayoum: 95, beni_suef: 95, minya: 95, asyut: 95, sohag: 95, qena: 95, luxor: 95, aswan: 95,
  north_sinai: 145, south_sinai: 145, red_sea: 145, matrouh: 145, new_valley: 145
};

function shippingForGovernorate(rawGov) {
  const key = String(rawGov || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SHIPPING_BY_GOV, key)) return SHIPPING_BY_GOV[key];
  const arabic = String(rawGov || '').trim();
  for (const [k, v] of Object.entries(GOV_NAMES)) {
    if (v === arabic) return SHIPPING_BY_GOV[k] ?? 0;
  }
  return 0;
}

// Unit price read from the products table (mirrors calcPrice() in product.html)
// Returns a finite number, or null when the product row is unusable.
function serverUnitPrice(product) {
  const base  = Number(product.price);
  const type  = product.discount_type || 'none';
  const value = product.discount_value === null || product.discount_value === undefined ? 0 : Number(product.discount_value);
  if (!Number.isFinite(base) || base < 0) return null;
  if (!type || type === 'none') return base;
  if (!Number.isFinite(value) || value < 0) return null;
  if (type === 'amount')  return Math.max(base - value, 0);
  if (type === 'percent') {
    // نسبة فوق 100 أو غير رقمية = بيانات منتج خاطئة، لا نبيع بسعر غلط
    if (value > 100) return null;
    return Math.max(Math.round(base - (base * value / 100)), 0);
  }
  return base;
}

// Telegram HTML: كل نص يأتي من العميل يجب أن يُهرَّب قبل parse_mode=HTML
function tgEsc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Promo codes are validated here, never in the browser
// Exact match only: a code is compared as a normalised string, so "%" or "_"
// cannot act as a wildcard and pull back an arbitrary active code.
async function resolvePromo(rawCode, subtotal) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { discount: 0, promo: null };
  const { data, error } = await supabase
    .from('promocodes')
    .select('code, discount_type, discount_value, min_spend, is_active, expiry_date')
    .limit(500);
  if (error) throw error;
  const row = (data || []).find(r => String(r.code || '').trim().toUpperCase() === code) || null;
  if (!row) return { discount: 0, promo: null, error: 'كود الخصم غير صحيح.' };
  if (row.is_active === false) return { discount: 0, promo: null, error: 'هذا الكود غير مفعّل حالياً.' };
  if (row.expiry_date && new Date(row.expiry_date) < new Date()) return { discount: 0, promo: null, error: 'هذا الكود منتهي الصلاحية.' };
  const min = Number(row.min_spend || 0);
  if (min > 0 && subtotal < min) return { discount: 0, promo: null, error: `الحد الأدنى للطلب لاستخدام هذا الكود هو EGP ${min}.` };
  const value = Number(row.discount_value || 0);
  const raw   = row.discount_type === 'percent' ? Math.round(subtotal * value / 100) : value;
  const discount = Math.min(Math.max(0, Math.round(raw)), subtotal);
  return { discount, promo: { code: row.code, discount_type: row.discount_type, discount_value: value } };
}

function generateOrderNumber() {
  const d = new Date();
  const date = d.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `VNT-${date}-${rand}`;
}

// ── WhatsApp Customer Notification ──────────────────────────
async function sendWhatsAppReceipt(orderData) {
  const waServiceUrl    = process.env.WA_SERVICE_URL;
  const waServiceSecret = process.env.WA_API_SECRET;
  if (!waServiceUrl || !waServiceSecret) {
    console.error('[WA] Receipt skipped: WA_SERVICE_URL / WA_API_SECRET are not configured');
    return false;
  }

  try {
    const res = await fetch(`${waServiceUrl}/send-order`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'x-api-secret':  waServiceSecret,
      },
      body: JSON.stringify(orderData),
      signal: AbortSignal.timeout(5000),
    });

    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) {}

    if (!res.ok) {
      console.error(`[WA] Receipt failed: HTTP ${res.status}`, text.slice(0, 400));
      return false;
    }
    if (data && data.success === false) {
      console.error('[WA] Receipt rejected by service:', String(data.error || text).slice(0, 400));
      return false;
    }

    console.log('[WA] Receipt accepted for', orderData.phone);
    return true;
  } catch (err) {
    console.error('[WA] Receipt request failed:', err.name, err.message);
    return false;
  }
}

// ── WhatsApp Admin Notification ──────────────────────────────
async function sendWhatsAppAdmin(orderData, message) {
  const waServiceUrl    = process.env.WA_SERVICE_URL;
  const waServiceSecret = process.env.WA_API_SECRET;
  if (!waServiceUrl || !waServiceSecret) {
    console.error('[WA Admin] Alert skipped: WA_SERVICE_URL / WA_API_SECRET are not configured');
    return false;
  }

  try {
    const res = await fetch(`${waServiceUrl}/send-admin-order`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'x-api-secret':  waServiceSecret,
      },
      body: JSON.stringify({
        phone:         '201001982117',
        orderNumber:   orderData.orderNumber,
        customerPhone: orderData.phone,
        message:       message,
      }),
      signal: AbortSignal.timeout(5000),
    });

    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) {}

    if (!res.ok) {
      console.error(`[WA Admin] Alert failed: HTTP ${res.status}`, text.slice(0, 400));
      return false;
    }
    if (data && data.success === false) {
      console.error('[WA Admin] Alert rejected by service:', String(data.error || text).slice(0, 400));
      return false;
    }

    console.log('[WA Admin] Alert accepted for order', orderData.orderNumber);
    return true;
  } catch (err) {
    console.error('[WA Admin] Alert request failed:', err.name, err.message);
    return false;
  }
}

async function sendTelegram(message, replyMarkup = null) {
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID || '7242279880';
  if (!token || !chatId) {
    console.error('[Telegram] Skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not configured');
    return false;
  }

  const body = { chat_id: chatId, text: message, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const plainBody = { chat_id: chatId, text: String(message).replace(/<[^>]*>/g, '') };
  if (replyMarkup) plainBody.reply_markup = replyMarkup;
  let payload = JSON.stringify(body);
  const deadline = Date.now() + 4500; // total budget for this notification

  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    try {
      const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    payload,
        signal:  AbortSignal.timeout(Math.min(4000, remaining)),
      });
      const text = await resp.text();
      if (resp.ok) {
        console.log(`[Telegram] sent (attempt ${attempt})`);
        return true;
      }
      console.error(`[Telegram] HTTP ${resp.status} (attempt ${attempt}):`, text.slice(0, 500));

      // 400 غالباً معناها HTML غير صالح من نص العميل: نعيد مرة واحدة كنص عادي بدون parse_mode
      if (resp.status === 400 && body.parse_mode) {
        console.error('[Telegram] retrying as plain text (HTML parse failed)');
        delete body.parse_mode;
        payload = JSON.stringify(plainBody);
        continue;
      }
      // 429 = محاولة أخرى، لا نعتبرها نهائية
      if (resp.status !== 429 && resp.status >= 400 && resp.status < 500) return false;
    } catch (e) {
      console.error(`[Telegram] attempt ${attempt} failed:`, e.name, e.message);
    }
    if (attempt === 1) await new Promise(r => setTimeout(r, 300));
  }

  console.error('[Telegram] gave up after retries — the order was saved but the alert was not delivered');
  return false;
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  // Rate limit: 10 orders per IP per hour
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  if (isRateLimited(`checkout:${ip}`, 10, 60 * 60 * 1000)) {
    return res.status(429).json({ success: false, error: 'محاولات كثيرة، حاول لاحقاً.' });
  }

  try {
    const body = req.body || {};
    const c = (typeof body.customer === 'object' && body.customer !== null) ? body.customer : {};

    // Customer Name (supports body.name, body.customer.name, or firstName + lastName)
    const firstName = (body.firstName || c.firstName || '').trim();
    const lastName  = (body.lastName  || c.lastName  || '').trim();
    let name = (body.name || c.name || '').trim();
    if (!name && (firstName || lastName)) {
      name = `${firstName} ${lastName}`.trim();
    }

    // Phone
    const phone = (body.phone || c.phone || '').trim();

    // Governorate
    const rawGov = (body.governorate || body.city || body.gov || c.governorate || c.city || c.gov || '').trim();
    const gov = GOV_NAMES[rawGov.toLowerCase()] || rawGov;

    // Address
    const address = (body.address || c.address || '').trim();

    // Notes
    const notes = (body.notes || c.notes || '').trim();

    // Payment method
    const payment = (body.payment || body.payment_method || c.payment || c.payment_method || 'cod').toLowerCase();

    // Items array (supports items or cart)
    const items = Array.isArray(body.items) ? body.items : (Array.isArray(body.cart) ? body.cart : (Array.isArray(c.items) ? c.items : []));

    // Money is computed on the server below. The request body is only allowed to name a promo code.
    const promoCode = body.promo_code || body.promoCode || body.code || c.promo_code || '';

    if (!name) {
      return res.status(400).json({ success: false, error: 'برجاء كتابة الاسم بالكامل' });
    }
    if (!phone) {
      return res.status(400).json({ success: false, error: 'برجاء إدخال رقم الهاتف' });
    }
    if (!rawGov) {
      return res.status(400).json({ success: false, error: 'برجاء اختيار المحافظة' });
    }
    if (!address) {
      return res.status(400).json({ success: false, error: 'برجاء كتابة العنوان بالتفصيل' });
    }
    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, error: 'سلة المشتريات فارغة' });
    }

    // Prices come from the products table, never from the request body
    const { data: dbProducts, error: productsError } = await supabase
      .from('products')
      .select('id, name, price, cost_price, discount_type, discount_value');
    if (productsError) throw productsError;

    const productMap = new Map((dbProducts || []).map(p => [String(p.id), p]));
    const safeItems = [];

    for (const item of items) {
      const itemId = String(item.id || '').substring(0, 100);
      const product = productMap.get(itemId);
      if (!product) {
        return res.status(400).json({ success: false, error: 'أحد المنتجات في السلة لم يعد متوفراً. برجاء تحديث السلة والمحاولة مرة أخرى.' });
      }
      const unitPrice = serverUnitPrice(product);
      // سعر غير صالح (فاضي، نص، أو خصم نسبة فوق 100) = لا نبيع بسعر غلط
      if (unitPrice === null || !Number.isFinite(unitPrice) || unitPrice <= 0) {
        console.error('[API /checkout] invalid product pricing for', itemId, {
          price: product.price, discount_type: product.discount_type, discount_value: product.discount_value,
        });
        return res.status(400).json({ success: false, error: 'سعر أحد المنتجات غير صحيح. برجاء التواصل مع المتجر.' });
      }
      safeItems.push({
        id:         itemId,
        name:       String(product.name || '').substring(0, 200),
        price:      Number(product.price || 0),
        qty:        Math.max(1, Math.min(99, parseInt(item.qty || item.quantity) || 1)),
        size:       item.size  ? String(item.size).substring(0, 10)  : null,
        color:      item.color ? String(item.color).substring(0, 50) : null,
        finalPrice: unitPrice,
        cost_price: Number(product.cost_price || 0)
      });
    }

    const calcSubtotal   = safeItems.reduce((sum, i) => sum + i.finalPrice * i.qty, 0);
    if (!Number.isFinite(calcSubtotal) || calcSubtotal <= 0) {
      return res.status(400).json({ success: false, error: 'إجمالي الطلب غير صحيح. برجاء تحديث السلة والمحاولة مرة أخرى.' });
    }
    const parsedShipping = Math.max(0, shippingForGovernorate(rawGov));

    const promoResult = await resolvePromo(promoCode, calcSubtotal);
    if (promoResult.error) {
      return res.status(400).json({ success: false, error: promoResult.error });
    }
    // خصم أول طلب: تلقائي، بدون كود، ولا يجتمع مع كود خصم يدوي
    let firstOrderApplied  = false;
    let firstOrderDiscount = 0;
    if (!promoResult.promo) {
      try {
        firstOrderApplied = await isFirstOrderPhone(supabase, phone);
        if (firstOrderApplied) {
          firstOrderDiscount = Math.round(calcSubtotal * FIRST_ORDER_PERCENT / 100);
        }
      } catch (firstOrderErr) {
        // فشل الفحص لا يجب أن يمنع الطلب: يُسجّل الطلب بدون خصم أول طلب
        console.error('[FirstOrder] eligibility check failed:', firstOrderErr.message);
        firstOrderApplied  = false;
        firstOrderDiscount = 0;
      }
    }

    const parsedDiscount = Math.max(0, Math.round((promoResult.discount || 0) + firstOrderDiscount));
    const parsedTotal    = Math.max(0, Math.round(calcSubtotal - parsedDiscount + parsedShipping));
    if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
      return res.status(400).json({ success: false, error: 'إجمالي الطلب غير صحيح. برجاء تحديث السلة والمحاولة مرة أخرى.' });
    }
    const orderNumber    = generateOrderNumber();

    // علامة يراها الأدمن في الطلب: خصم أول طلب مطبّق
    const notesForOrder = firstOrderApplied
      ? `[خصم أول طلب ${FIRST_ORDER_PERCENT}%] ${notes}`.trim()
      : notes;

    const { data, error } = await supabase
      .from('orders')
      .insert([{
        order_number:   orderNumber,
        customer_name:  name.substring(0, 100),
        phone:          phone.substring(0, 20),
        governorate:    gov.substring(0, 50),
        address:        address.substring(0, 500),
        notes:          notesForOrder ? notesForOrder.substring(0, 500) : null,
        payment_method: payment,
        items:          safeItems,
        subtotal:       calcSubtotal,
        shipping_cost:  parsedShipping,
        total:          parsedTotal,
        status:         'pending',
      }])
      .select()
      .single();

    if (error) throw error;

    // ── WhatsApp customer receipt (runs in parallel with the Telegram alert) ──
    const waReceiptPromise = sendWhatsAppReceipt({
      phone:        phone,
      customerName: name,
      orderNumber:  orderNumber,
      items:        safeItems,
      subtotal:     calcSubtotal,
      shipping:     parsedShipping,
      discount:     parsedDiscount,
      total:        parsedTotal,
      address:      address,
      governorate:  gov,
      notes:        notes || '',
    });

    // Telegram notification
    // كل ما يأتي من العميل يُهرَّب هنا: علامة < أو & في الاسم أو العنوان كانت توقف التنبيه بالكامل
    const itemsText = safeItems
      .map(i => `• ${tgEsc(i.name)} [${tgEsc(i.size || 'N/A')}] ×${i.qty} = EGP ${i.finalPrice * i.qty}`)
      .join('\n');

    const inlineKeyboard = {
      inline_keyboard: [
        [
          { text: '✅ مراجعة وموافقة (review)', callback_data: `st_${orderNumber}_review` },
          { text: '🚚 خرج للشحن (shipped)', callback_data: `st_${orderNumber}_shipped` }
        ],
        [
          { text: '🎉 تم التسليم (delivered)', callback_data: `st_${orderNumber}_delivered` },
          { text: '❌ رفض (rejected)', callback_data: `st_${orderNumber}_rejected` }
        ]
      ]
    };

    const discountLine = parsedDiscount > 0
      ? `🏷️ <b>الخصم:</b> -EGP ${parsedDiscount}${firstOrderApplied ? ` (أول طلب ${FIRST_ORDER_PERCENT}%)` : ''}\n`
      : '';

    const telegramOk = await sendTelegram(
      `━━━━━━━━━━━━━━ 🛒 <b>طلب جديد!</b> ━━━━━━━━━━━━━━\n` +
      `🆔 <b>رقم الطلب:</b> <code>${orderNumber}</code>\n` +
      `👤 <b>العميل:</b> ${tgEsc(name)}\n` +
      `📞 <b>الهاتف:</b> ${tgEsc(phone)}\n` +
      `📍 <b>المحافظة:</b> ${tgEsc(gov)}\n` +
      `🏠 <b>العنوان:</b> ${tgEsc(address)}\n` +
      `💳 <b>طريقة الدفع:</b> ${payment === 'cod' ? 'الدفع عند الاستلام (COD)' : tgEsc(payment)}\n` +
      `📝 <b>ملاحظات:</b> ${tgEsc(notes || 'لا يوجد')}\n\n` +
      `📦 <b>المنتجات:</b>\n${itemsText}\n\n` +
      `💰 <b>المجموع:</b> EGP ${calcSubtotal}\n` +
      discountLine +
      `🚚 <b>الشحن:</b> EGP ${parsedShipping}\n` +
      `✅ <b>الإجمالي المطلوب:</b> EGP ${parsedTotal}`,
      inlineKeyboard
    );
    const waReceiptOk = await waReceiptPromise;

    // WhatsApp Admin Notification to 01001982117
    const waItemsList = safeItems
      .map(i => `• *${i.name}* [${i.size || 'N/A'}] ×${i.qty} — EGP ${i.finalPrice * i.qty}`)
      .join('\n');
    const waDiscountText = parsedDiscount > 0
      ? `\n🏷️ *الخصم:* -EGP ${parsedDiscount}${firstOrderApplied ? ` (أول طلب ${FIRST_ORDER_PERCENT}%)` : ''}`
      : '';
    const cleanCustomerPhone = (phone || '').toString().replace(/\D/g, '');
    const directChatUrl = cleanCustomerPhone.startsWith('01') ? `https://wa.me/2${cleanCustomerPhone}` : `https://wa.me/${cleanCustomerPhone}`;

    sendWhatsAppAdmin(
      { orderNumber, phone: cleanCustomerPhone },
      `🚨 *طلب جديد في VEXIS!* 🛒\n\n` +
      `🆔 *رقم الطلب:* \`${orderNumber}\`\n` +
      `👤 *العميل:* ${name}\n` +
      `📞 *الهاتف:* ${phone}\n` +
      `📍 *العنوان:* ${gov} — ${address}\n` +
      `💳 *طريقة الدفع:* ${payment === 'cod' ? 'عند الاستلام (COD)' : payment}\n` +
      (notes ? `📝 *ملاحظات:* ${notes}\n` : '') +
      `\n📦 *المنتجات:*\n${waItemsList}\n` +
      waDiscountText +
      `🚚 *الشحن:* EGP ${parsedShipping}\n` +
      `💵 *المطلوب عند الاستلام:* *EGP ${parsedTotal}*\n\n` +
      `🔗 *بدء محادثة مباشرة مع العميل:*\n${directChatUrl}\n\n` +
      `━━━━━━━━━━━━━━━━━━━\n` +
      `⚙️ *أوامر سريعة للتحكم:*\n` +
      `• \`قبول ${orderNumber}\`\n` +
      `• \`شحن ${orderNumber}\`\n` +
      `• \`تسليم ${orderNumber}\`\n` +
      `• \`رفض ${orderNumber} [السبب]\``
    );

    // Check total tax threshold on every new order (3 EGP tax / order)
    try {
      const { count } = await supabase.from('orders').select('*', { count: 'exact', head: true });
      const currentTax = (count || 0) * 3;
      if (currentTax >= 100) {
        const waUrl = `https://wa.me/201001982117?text=${encodeURIComponent(`مرحباً، أود سداد الضريبة المستحقة قدرها ${currentTax} ج.م الخاصة بمتجر VEXIS.`)}`;
        sendTelegram(
          `🚨 <b>تنبيه عاجل: تجاوزت قيمة الضريبة المستحقة 100 ج.م!</b> 🚨\n\n` +
          `إجمالي عدد الطلبات: <b>${count}</b> طلبات\n` +
          `إجمالي الضريبة المستحقة: <b>${currentTax} ج.م</b>\n\n` +
          `اضغط على زر "ادفع الآن" لفتح الواتساب وسداد المستحق مباشرة.`,
          {
            inline_keyboard: [
              [{ text: `💳 ادفع الآن (${currentTax} ج.م)`, url: waUrl }]
            ]
          }
        );
      }
    } catch (taxErr) {
      console.error('[Tax Threshold Check Error]', taxErr);
    }

    return res.status(201).json({
      success:      true,
      id:           data.id,
      order_id:     data.order_number,
      order_number: data.order_number,
      subtotal:     calcSubtotal,
      discount:     parsedDiscount,
      shipping:     parsedShipping,
      total:        parsedTotal,
      first_order:            firstOrderApplied,
      first_order_discount:   firstOrderDiscount,
      notifications: {
        telegram:         telegramOk === true,
        whatsapp_receipt: waReceiptOk === true,
      },
    });

  } catch (err) {
    console.error('[API /checkout]', err);
    return res.status(500).json({ success: false, error: safeError(err) });
  }
}
