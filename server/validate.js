const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function cleanSlug(input) {
  const slug = String(input || '').trim().toLowerCase();
  if (!SLUG.test(slug) || slug.length > 40) {
    throw new Error('Store slug must be lowercase letters, numbers, and hyphens (max 40).');
  }
  return slug;
}

export function cleanVariantMap(input) {
  if (input == null || input === '') return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('variant_map must be an object of option names to arrays of values.');
  }
  const entries = Object.entries(input);
  if (entries.length > 3) {
    throw new Error('variant_map supports at most 3 options (Shopify’s limit).');
  }
  const out = {};
  for (const [key, values] of entries) {
    const name = String(key).trim().slice(0, 40);
    if (!name) continue;
    if (!Array.isArray(values)) {
      throw new Error(`variant_map.${name} must be an array of values.`);
    }
    const cleaned = [...new Set(values.map((v) => String(v).trim()).filter(Boolean))].slice(0, 30);
    if (cleaned.length) out[name] = cleaned;
  }
  return out;
}

function text(value, { max, label, required = false }) {
  const str = value == null ? '' : String(value).trim();
  if (required && !str) throw new Error(`${label} is required.`);
  if (str.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return str;
}

function httpUrl(value, { label, required = false, allowPath = false }) {
  const str = text(value, { max: 2000, label, required });
  if (!str) return '';
  if (/^https?:\/\//i.test(str)) return str;
  if (allowPath && str.startsWith('/')) return str;
  throw new Error(`${label} must be an http(s) URL.`);
}

export function validateCandidateInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Candidate body must be a JSON object.');
  }
  const store = text(body.store, { max: 40, label: 'store', required: true }).toLowerCase();
  if (!SLUG.test(store)) throw new Error('store must be a shop slug such as adler-house.');

  const cost = body.cost_cny == null || body.cost_cny === '' ? 0 : Number(body.cost_cny);
  if (!Number.isFinite(cost) || cost < 0 || cost > 1_000_000) {
    throw new Error('cost_cny must be a number from 0 to 1000000.');
  }

  let margin = body.margin_pct == null || body.margin_pct === '' ? 55 : Number(body.margin_pct);
  if (!Number.isFinite(margin) || margin < 0 || margin > 90) {
    throw new Error('margin_pct must be a number from 0 to 90.');
  }

  let keywordVolume = null;
  if (body.keyword_volume != null && body.keyword_volume !== '') {
    keywordVolume = Number(body.keyword_volume);
    if (!Number.isInteger(keywordVolume) || keywordVolume < 0) {
      throw new Error('keyword_volume must be a whole number, or omitted.');
    }
  }

  let trend = null;
  if (body.trend_score != null && body.trend_score !== '') {
    trend = Number(body.trend_score);
    if (!Number.isFinite(trend) || trend < 0 || trend > 1) {
      throw new Error('trend_score must be a number from 0 to 1, or omitted.');
    }
  }

  const aspect = text(body.aspect_ratio || '', { max: 12, label: 'aspect_ratio' });
  if (aspect && !/^\d{1,2}:\d{1,2}$/.test(aspect)) {
    throw new Error('aspect_ratio must look like 1:1 or 4:5.');
  }

  const currency = (text(body.currency || 'CNY', { max: 8, label: 'currency' }) || 'CNY').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency must be a 3-letter code such as CNY.');

  return {
    store,
    supplier_url: httpUrl(body.supplier_url, { label: 'supplier_url', required: true }),
    supplier_image_url: httpUrl(body.supplier_image_url || '', {
      label: 'supplier_image_url',
      allowPath: true,
    }),
    cost_cny: cost,
    cost_currency: currency,
    keyword_title: text(body.keyword_title, { max: 300, label: 'keyword_title', required: true }),
    variant_map: cleanVariantMap(body.variant_map),
    size_chart_url: httpUrl(body.size_chart_url || '', { label: 'size_chart_url' }),
    aspect_ratio: aspect,
    margin_pct: margin,
    keyword_volume: keywordVolume,
    trend_score: trend,
    notes: text(body.notes || '', { max: 4000, label: 'notes' }),
    category: text(body.category || '', { max: 80, label: 'category' }),
  };
}

export function validateStoreDraft(body) {
  if (!body || typeof body !== 'object') throw new Error('Store body must be a JSON object.');
  const market = String(body.market || '').trim().toUpperCase();
  if (!['US', 'CA', 'UK', 'DE'].includes(market)) {
    throw new Error('market must be US, CA, UK, or DE.');
  }
  return {
    slug: cleanSlug(body.slug),
    name: text(body.name, { max: 80, label: 'name', required: true }),
    market,
  };
}
