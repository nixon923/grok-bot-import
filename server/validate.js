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

export function cleanCategoryPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parts = raw.split('>').map((part) => part.trim().toUpperCase()).filter(Boolean);
  if (!parts.length) return '';
  if (parts.some((part) => !/^[A-Z0-9][A-Z0-9-]{0,24}$/.test(part))) {
    throw new Error('category_path must look like WOMEN>CLOTHING.');
  }
  const path = parts.join('>');
  if (path.length > 80) throw new Error('category_path must be 80 characters or fewer.');
  return path;
}

export function cleanWeekTag(value) {
  const week = String(value == null ? '' : value).trim();
  if (!week) return '';
  if (week.length > 32 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(week)) {
    throw new Error('week must be a short tag such as 2026-W45.');
  }
  return week;
}

export function cleanVariantStock(input) {
  if (input == null || input === '') return [];
  if (!Array.isArray(input)) throw new Error('variant_stock must be an array.');
  if (input.length > 100) throw new Error('variant_stock supports at most 100 variants.');
  return input.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`variant_stock[${index}] must be an object.`);
    }
    const options = {};
    const source = row.options && typeof row.options === 'object' && !Array.isArray(row.options)
      ? row.options
      : {};
    for (const [key, value] of Object.entries(source)) {
      const name = String(key).trim().slice(0, 40);
      const optionValue = String(value ?? '').trim().slice(0, 80);
      if (name && optionValue) options[name] = optionValue;
    }
    let qty = null;
    if (row.qty != null && row.qty !== '') {
      qty = Number(row.qty);
      if (!Number.isFinite(qty) || qty < 0 || qty > 1_000_000) {
        throw new Error(`variant_stock[${index}].qty must be a number from 0 up.`);
      }
      qty = Math.round(qty);
    }
    const oos = row.oos === true || row.out_of_stock === true || row.in_stock === false;
    return { options, qty, oos };
  });
}

function flag(value) {
  return value === true || value === 1 || value === '1' || value === 'yes' || value === 'true';
}

function cleanUrlList(input) {
  if (input == null || input === '') return [];
  if (!Array.isArray(input)) throw new Error('supplier_images must be an array of URLs.');
  return input.slice(0, 24).map((url, index) => httpUrl(url, { label: `supplier_images[${index}]`, allowPath: true })).filter(Boolean);
}

function stockInput(source) {
  if (source.variant_stock != null && source.variant_stock !== '') return source.variant_stock;
  if (!Array.isArray(source.variants) || !source.variants.length) return [];
  const looksLikeStock = source.variants.every((row) => row && typeof row === 'object' && !Array.isArray(row) && (
    row.options || row.qty != null || row.oos != null || row.in_stock != null || row.out_of_stock != null
  ));
  return looksLikeStock ? source.variants : [];
}

export function optionalCandidateFields(body) {
  const source = body || {};
  let competitorPrice = null;
  if (source.competitor_price != null && source.competitor_price !== '') {
    competitorPrice = Number(source.competitor_price);
    if (!Number.isFinite(competitorPrice) || competitorPrice < 0 || competitorPrice > 1_000_000) {
      throw new Error('competitor_price must be a number from 0 to 1000000, or omitted.');
    }
    competitorPrice = Math.round((competitorPrice + Number.EPSILON) * 100) / 100;
  }
  const aspect = text(source.aspect_ratio || '', { max: 12, label: 'aspect_ratio' });
  if (aspect && !/^\d{1,2}:\d{1,2}$/.test(aspect)) {
    throw new Error('aspect_ratio must look like 1:1 or 4:5.');
  }
  return {
    competitor_url: httpUrl(source.competitor_url || '', { label: 'competitor_url' }),
    competitor_price: competitorPrice,
    category_path: cleanCategoryPath(source.category_path || ''),
    week_tag: cleanWeekTag(source.week ?? source.week_tag ?? ''),
    generate_images: flag(source.generate_images),
    background_key: text(source.background || source.background_key || '', { max: 80, label: 'background' }),
    variant_stock: cleanVariantStock(stockInput(source)),
    supplier_images: cleanUrlList(source.supplier_images),
    aspect_ratio: aspect,
  };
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

  const currency = (text(body.currency || 'CNY', { max: 8, label: 'currency' }) || 'CNY').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency must be a 3-letter code such as CNY.');
  const extra = optionalCandidateFields(body);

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
    aspect_ratio: extra.aspect_ratio,
    margin_pct: margin,
    keyword_volume: keywordVolume,
    trend_score: trend,
    notes: text(body.notes || '', { max: 4000, label: 'notes' }),
    category: text(body.category || '', { max: 80, label: 'category' }),
    competitor_url: extra.competitor_url,
    competitor_price: extra.competitor_price,
    category_path: extra.category_path,
    week_tag: extra.week_tag,
    generate_images: extra.generate_images,
    background_key: extra.background_key,
    variant_stock: extra.variant_stock,
    supplier_images: extra.supplier_images,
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
