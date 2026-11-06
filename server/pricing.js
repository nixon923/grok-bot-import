export function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// Landed = product converted from CNY + duty + shipping.
// Retail ex VAT = landed / (1 - margin). Margin is (price - cost) / price.
// Retail = ex VAT + VAT. UK and DE prices are what the customer pays.
export function priceFor(candidate, store) {
  const cost = Math.max(0, Number(candidate.cost_cny) || 0);
  const rate = Number(store.cny_per_currency);
  const fx = Number.isFinite(rate) && rate > 0 ? rate : 1;
  const productLocal = cost / fx;
  const dutyPct = clampPct(store.duty_pct);
  const duty = productLocal * (dutyPct / 100);
  const shipping = Math.max(0, Number(store.shipping_local) || 0);
  const landed = productLocal + duty + shipping;
  let margin = Number(candidate.margin_pct);
  if (!Number.isFinite(margin)) margin = 55;
  if (margin < 0) margin = 0;
  if (margin > 90) margin = 90;
  const retailExVat = landed / (1 - margin / 100);
  const vatPct = clampPct(store.vat_pct);
  const vat = retailExVat * (vatPct / 100);
  const retail = retailExVat + vat;
  return {
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    cny_per_currency: fx,
    product_local: money(productLocal),
    duty_pct: dutyPct,
    duty: money(duty),
    shipping: money(shipping),
    landed: money(landed),
    margin_pct: margin,
    retail_ex_vat: money(retailExVat),
    vat_pct: vatPct,
    vat: money(vat),
    retail: money(retail),
  };
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > 100) return 100;
  return n;
}
