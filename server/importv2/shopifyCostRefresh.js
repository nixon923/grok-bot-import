/**
 * R64: Refresh Shopify inventoryItem.unitCost for already-pushed products.
 * Recomputes landed cost with the new fee formula and updates ONLY the cost —
 * never price, never compare-at.
 *
 * dry_run (default true): returns a summary of what would change without writing.
 * dry_run false: applies the updates.
 */
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { landedFromSupplier, detectShippingRoute } from '../charmPricing.js';
import { resolveCostCny, resolveWeightG } from './pipelineEconomics.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';

function normalizeDomain(store) {
  return String(store?.shopify_domain || store?.shop_domain || '').trim().replace(/^https?:\/\//, '');
}

async function shopifyGql(db, store, query, variables = {}) {
  const domain = normalizeDomain(store);
  if (!domain) throw new Error('No Shopify domain configured for this store.');
  const url = `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const response = await shopifyAdminFetch(db, store, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Shopify GraphQL ${response.status}`);
  if (json.errors?.length) throw new Error(json.errors[0]?.message || 'Shopify GraphQL error');
  return json.data || {};
}

const VARIANT_COST_QUERY = `
  query variantCosts($id: ID!) {
    product(id: $id) {
      id
      variants(first: 100) {
        nodes {
          id
          sku
          inventoryItem {
            id
            unitCost { amount currencyCode }
          }
        }
      }
    }
  }
`;

const INVENTORY_ITEM_UPDATE = `
  mutation inventoryItemUpdate($id: ID!, $input: InventoryItemUpdateInput!) {
    inventoryItemUpdate(id: $id, input: $input) {
      inventoryItem { id unitCost { amount currencyCode } }
      userErrors { field message }
    }
  }
`;

function computeNewCost(payload, store, skuId) {
  const route = detectShippingRoute(payload.tags || []);
  const baseWeightG = resolveWeightG(payload);
  const domesticCny = Number(payload.domesticShippingRMB || 0);

  // Try to find variant-specific cost
  if (skuId) {
    const combos = payload.variantCombinations || [];
    const match = combos.find((c) => String(c.skuId || '') === String(skuId));
    if (match && Number(match.price || 0) > 0) {
      const costCny = Number(match.price);
      return landedFromSupplier(costCny, store, {
        domesticCny,
        weightG: (Number(match.weight || 0) || baseWeightG) || undefined,
        route,
      });
    }
  }

  // Fall back to base cost
  const costCny = resolveCostCny(payload);
  if (!costCny) return null;
  return landedFromSupplier(costCny, store, {
    domesticCny,
    weightG: baseWeightG || undefined,
    route,
  });
}

export async function refreshShopifyCosts(db, store, { dryRun = true } = {}) {
  // Find all pushed jobs with a known CNY supplier cost
  const rows = db.prepare(`
    SELECT id, payload_json, shopify_product_id
    FROM intake_jobs
    WHERE store_slug = ?
      AND shopify_product_id IS NOT NULL
      AND shopify_product_id != ''
  `).all(store.slug);

  // Filter to jobs that have a computable CNY cost
  const jobsWithCost = [];
  for (const row of rows) {
    let payload;
    try { payload = JSON.parse(row.payload_json || '{}'); } catch { continue; }
    const costCny = resolveCostCny(payload);
    // Also check variantCombinations
    const comboCosts = (payload.variantCombinations || []).some((c) => Number(c.price || 0) > 0);
    if (!costCny && !comboCosts) continue;
    if (payload.price_manual) continue; // never touch manually-priced jobs
    jobsWithCost.push({ id: row.id, payload, productId: row.shopify_product_id });
  }

  if (!jobsWithCost.length) {
    return {
      dry_run: dryRun,
      total_products: 0,
      total_variants: 0,
      examples: [],
      message: 'No pushed products with a known supplier cost.',
    };
  }

  // For dry run, sample up to 5 products to show examples
  const sampleJobs = jobsWithCost.slice(0, dryRun ? 5 : jobsWithCost.length);
  const examples = [];
  let totalVariants = 0;

  for (const job of sampleJobs) {
    let productData;
    try {
      productData = await shopifyGql(db, store, VARIANT_COST_QUERY, { id: job.productId });
    } catch {
      continue;
    }
    const variants = productData?.product?.variants?.nodes || [];
    for (const v of variants) {
      // Extract sku_id: the part after the last '-' in the SKU
      const skuParts = String(v.sku || '').split('-');
      const skuId = skuParts.length > 1 ? skuParts[skuParts.length - 1] : '';
      const newCost = computeNewCost(job.payload, store, skuId);
      if (newCost == null || !(newCost > 0)) continue;
      const oldCost = v.inventoryItem?.unitCost?.amount
        ? parseFloat(v.inventoryItem.unitCost.amount)
        : null;
      if (Math.abs((oldCost ?? 0) - newCost) < 0.005) continue; // unchanged
      totalVariants++;
      if (examples.length < 5) {
        examples.push({
          sku: v.sku,
          old_cost: oldCost,
          new_cost: newCost,
          inventory_item_id: v.inventoryItem?.id,
        });
      }
    }
  }

  if (dryRun) {
    // Count total variants across all jobs (approximate without full Shopify query)
    // Use the first batch to estimate, then extrapolate from payload variant counts
    let approxVariants = totalVariants;
    if (sampleJobs.length < jobsWithCost.length) {
      const avgPerProduct = totalVariants / (sampleJobs.length || 1);
      approxVariants = Math.round(avgPerProduct * jobsWithCost.length);
    }
    return {
      dry_run: true,
      total_products: jobsWithCost.length,
      total_variants: approxVariants,
      examples,
      message: `Dry run: ${jobsWithCost.length} products, ~${approxVariants} variants would be updated.`,
    };
  }

  // Full run: update all jobs
  let updatedVariants = 0;
  let updatedProducts = 0;
  const errors = [];

  for (const job of jobsWithCost) {
    let productData;
    try {
      productData = await shopifyGql(db, store, VARIANT_COST_QUERY, { id: job.productId });
    } catch (err) {
      errors.push({ product_id: job.productId, error: err.message });
      continue;
    }
    const variants = productData?.product?.variants?.nodes || [];
    let productUpdated = false;

    for (const v of variants) {
      const skuParts = String(v.sku || '').split('-');
      const skuId = skuParts.length > 1 ? skuParts[skuParts.length - 1] : '';
      const newCost = computeNewCost(job.payload, store, skuId);
      if (newCost == null || !(newCost > 0)) continue;
      const inventoryItemId = v.inventoryItem?.id;
      if (!inventoryItemId) continue;

      try {
        const result = await shopifyGql(db, store, INVENTORY_ITEM_UPDATE, {
          id: inventoryItemId,
          input: { cost: newCost.toFixed(2) },
        });
        const userErrors = result?.inventoryItemUpdate?.userErrors || [];
        if (userErrors.length) {
          errors.push({ sku: v.sku, error: userErrors[0].message });
          continue;
        }
        updatedVariants++;
        productUpdated = true;
      } catch (err) {
        errors.push({ sku: v.sku, error: err.message });
      }
    }
    if (productUpdated) updatedProducts++;
  }

  return {
    dry_run: false,
    total_products: updatedProducts,
    total_variants: updatedVariants,
    errors: errors.slice(0, 20),
    message: `Updated cost on ${updatedVariants} variants across ${updatedProducts} products.`,
  };
}
