function getCleanImageKey(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const clean = url.split('?')[0].split('#')[0];
    const parts = clean.split('/');
    return parts[parts.length - 1].toLowerCase();
  } catch (e) {
    return url.toLowerCase().trim();
  }
}

function optimizeCloudinary(url, width = 1200) {
  if (!url || typeof url !== 'string') return url;
  if (url.includes('res.cloudinary.com') && url.includes('/image/upload/')) {
    if (/\/image\/upload\/[^/]+\//.test(url) && (url.includes('f_auto') || url.includes('q_auto') || url.includes('w_'))) {
      return url.replace(/\/image\/upload\/[^/]+\//, `/image/upload/f_auto,q_auto,w_${width},c_limit/`);
    }
    if (!url.includes('/f_auto') && !url.includes('/q_auto')) {
      return url.replace('/image/upload/', `/image/upload/f_auto,q_auto,w_${width},c_limit/`);
    }
  }
  return url;
}

/* ══════════════════════════════════════════════
   Live data loader — replaces the old mock arrays.
   Fetches real products/categories from the PHP API
   and exposes them the same way old code expected,
   plus fires events so pages can re-render once data arrives.
   ══════════════════════════════════════════════ */

// Keep these defined immediately so nothing throws if read
// before the fetch resolves (e.g. inline scripts running early).
window.mockProducts = [];
window.mockCategories = [{ slug: '', name: 'All', emoji: '👕' }];

window.productsReady = false;
window.categoriesReady = false;

// Basic slug → emoji fallback (DB categories table has no emoji column).
// Extend this list as you add real categories.
const CATEGORY_EMOJI_MAP = {
  compression: '👕',
  shorts: '🩳',
  hoodies: '🧥',
  sneakers: '👟',
  slippers: '🩴',
  sports: '🏃',
};

function guessEmoji(slug) {
  return CATEGORY_EMOJI_MAP[slug] || '👕';
}

async function loadProducts() {
  try {
    const res = await fetch('/api/products', {
      method: 'GET',
      
    });
    const data = await res.json();

    if (!data.success) throw new Error(data.error || 'Failed to load products');

    window.mockProducts = (data.products || []).map(p => {
      const rawDesc = p.description || '';
      const isOos = rawDesc.includes('[OUT_OF_STOCK]') || Boolean(p.is_out_of_stock);
      const cleanDesc = rawDesc.replace(/\[OUT_OF_STOCK\]\s*/g, '').trim();

      // Deduplicate gallery items
      const rawGallery = Array.isArray(p.gallery) && p.gallery.length ? p.gallery : (p.image_url ? [p.image_url] : []);
      const dedupedGallery = [];
      const seenGalleryKeys = new Set();
      rawGallery.forEach(u => {
        if (!u) return;
        const k = getCleanImageKey(u);
        if (k && !seenGalleryKeys.has(k)) {
          seenGalleryKeys.add(k);
          dedupedGallery.push(optimizeCloudinary(u, 1200));
        }
      });

      const mainImg = optimizeCloudinary(
        (p.image_url && p.image_url !== "0" && p.image_url !== 0)
          ? p.image_url
          : (dedupedGallery.length ? dedupedGallery[0] : null),
        1200
      );

      // Only set image_hover if there is an actually distinct second image
      const hoverImg = (dedupedGallery.length > 1 && getCleanImageKey(dedupedGallery[1]) !== getCleanImageKey(mainImg))
        ? dedupedGallery[1]
        : null;

      return {
        id: p.id,
        name: p.name,
        type: p.type,
        price: Number(p.price),
        discount_type: p.discount_type || 'none',
        discount_value: Number(p.discount_value || 0),
        image_url: mainImg,
        image_hover: hoverImg,
        gallery: dedupedGallery,
        sizes: Array.isArray(p.sizes) ? p.sizes : [],
        colors: Array.isArray(p.colors) ? p.colors : [],
        created_at: p.created_at || new Date().toISOString(),
        description: cleanDesc,
        is_out_of_stock: isOos,
      };
    });

    window.productsReady = true;
    window.dispatchEvent(new CustomEvent('productsLoaded', { detail: window.mockProducts }));
  } catch (err) {
    console.error('Failed to load products from API:', err);
    window.mockProducts = [
      {
        id: 'vx-compression-black',
        name: 'VEXIS Pro Compression T-Shirt - Black',
        type: 'compression',
        price: 499,
        discount_type: 'percent',
        discount_value: 20,
        image_url: 'shrt.jpeg',
        image_hover: 'shrt.jpeg',
        gallery: ['shrt.jpeg', 'بدايه.jpeg'],
        sizes: ['S', 'M', 'L', 'XL'],
        colors: [{ name: 'Black', hex: '#111111' }, { name: 'White', hex: '#ffffff' }],
        created_at: new Date().toISOString(),
        description: 'Engineered Dri-Fit high-performance compression wear designed for physique definition and elite gym training.'
      },
      {
        id: 'vx-series-pack',
        name: 'VEXIS Athletic Compression Wear - Navy',
        type: 'compression',
        price: 450,
        discount_type: 'none',
        discount_value: 0,
        image_url: 'shrt.jpeg',
        image_hover: 'بدايه.jpeg',
        gallery: ['shrt.jpeg', 'بدايه.jpeg'],
        sizes: ['S', 'M', 'L', 'XL'],
        colors: [{ name: 'Navy', hex: '#1e3a8a' }, { name: 'أسود', hex: '#111111' }],
        created_at: new Date().toISOString(),
        description: 'Engineered Dri-Fit high-performance compression wear designed for physique definition and elite gym training.'
      }
    ];
    window.productsReady = true;
    window.dispatchEvent(new CustomEvent('productsLoaded', { detail: window.mockProducts }));
  }
}

async function loadCategories() {
  try {
    const res = await fetch('/api/categories', {
      method: 'GET',
      
    });
    const data = await res.json();

    if (!data.success) throw new Error(data.error || 'Failed to load categories');

    const dbCategories = (data.categories || []).map(c => ({
      slug: c.slug,
      name: c.name,
      emoji: guessEmoji(c.slug),
    }));

    window.mockCategories = [{ slug: '', name: 'الكل', emoji: '👕' }, ...dbCategories];

    window.categoriesReady = true;
    window.dispatchEvent(new CustomEvent('categoriesLoaded', { detail: window.mockCategories }));
  } catch (err) {
    console.error('Failed to load categories from API:', err);
    window.categoriesReady = true;
    window.dispatchEvent(new CustomEvent('categoriesLoaded', { detail: window.mockCategories }));
  }
}

// Kick off both loads immediately.
loadProducts();
loadCategories();