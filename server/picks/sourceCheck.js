// R107: preview what a shelf pick will import from its competitor Shopify page.
// One product fetch, no AI, nothing stored. Lets the person see a missing size
// chart (and paste one) or missing colour thumbnails before importing.
import { fetchSpyShopifyProduct } from '../spy/v2Import.js';
import { scrapedFromShopifyProduct } from '../intake/normalize.js';
import { extractSpySizeChart } from '../spy/sizeChartExtract.js';
import { detectShoeListing } from '../importv2/shoeSizes.js';

const cache = new Map(); // pick id → { at, out }
const TTL_MS = 10 * 60 * 1000;

export async function shelfSourceCheck(db, id, { fetchImpl = fetch, now = Date.now() } = {}) {
  const row = db.prepare('SELECT id, source, source_id, product_url, department FROM pick_items WHERE id = ?').get(Number(id));
  if (!row) throw Object.assign(new Error('Pick not found.'), { status: 404 });
  if (row.source !== 'spy') return { id: row.id, source: row.source, checked: false };
  const hit = cache.get(row.id);
  if (hit && now - hit.at < TTL_MS) return hit.out;
  const spy = db.prepare('SELECT product_url, class_department, category_path FROM spy_products WHERE id = ?').get(row.source_id);
  const url = spy?.product_url || row.product_url;
  if (!url) throw new Error('No competitor link.');
  const product = await fetchSpyShopifyProduct(url, fetchImpl);
  const scraped = scrapedFromShopifyProduct(product);
  const colors = new Set();
  const sizes = new Set();
  let inStock = 0;
  for (const v of scraped.variants || []) {
    if (v.options?.Color) colors.add(v.options.Color);
    if (v.options?.Size) sizes.add(v.options.Size);
    if (v.stock !== 0) inStock++;
  }
  const thumbs = [...colors].filter((c) => scraped.variant_images?.[c]).length;
  const shoe = detectShoeListing([String(spy?.class_department || row.department || '').toUpperCase(), String(spy?.category_path || '').toUpperCase().includes('SHOE') ? 'SHOES' : ''].filter(Boolean));
  const chart = shoe ? { found: true, source: 'store_shoe_chart' } : extractSpySizeChart(product);
  const out = {
    id: row.id,
    source: 'spy',
    checked: true,
    images: (scraped.images || []).length,
    variants: (scraped.variants || []).length,
    in_stock: inStock,
    colors: colors.size,
    color_thumbs: thumbs,
    sizes: [...sizes].slice(0, 20),
    size_chart: { found: Boolean(chart.found), source: chart.source || null, needed: sizes.size > 0 && !shoe },
    description: Boolean(product.body_html),
    warnings: product._spy_warnings || [],
  };
  cache.set(row.id, { at: now, out });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return out;
}
