const STOP = new Set(['the', 'and', 'for', 'with', 'womens', 'women', 'mens', 'men', 'ladies', 'damen', 'herren']);

const FW = /\b(fall|autumn|winter|wool|coat|parka|knit|sweater|jumper|cashmere|fleece|boot|scarf|thermal|corduroy|flannel|puffer|turtleneck|pullover)\b/i;
const SS = /\b(spring|summer|linen|sandal|shorts|swim|bikini|sundress|resort|espadrille)\b/i;

export function seasonOf(text) {
  const fw = FW.test(String(text || ''));
  const ss = SS.test(String(text || ''));
  if (fw && !ss) return 'fw';
  if (ss && !fw) return 'ss';
  return 'all';
}

export function classifyAudience({ title, productType, tags, storeCategory }) {
  const hay = `${title || ''} ${productType || ''} ${(tags || []).join(' ')}`.toLowerCase();
  const store = String(storeCategory || '').toLowerCase();
  if (/\b(home|cushion|linen|decor|kitchen|throw|blanket)\b/.test(hay) || /\bhome\b/.test(store)) {
    return { audience: 'home', category_path: 'MISC>ALL' };
  }
  const men = /\b(men|mens|herren)\b/.test(hay) && !/\bwomen/.test(hay);
  const women = /\b(women|womens|ladies|damen|femme)\b/.test(hay) || (/\bwomen/.test(store) && !men);
  let audience = men ? 'men' : women ? 'women' : 'general';
  if (audience === 'general' && /\bmen/.test(store)) audience = 'men';
  let kind = 'CLOTHING';
  if (/\b(shoe|shoes|boot|boots|loafer|sneaker|sandal|heel|heels|trainer)\b/.test(hay)) kind = 'SHOES';
  else if (/\b(bag|bags|tote|clutch|purse)\b/.test(hay)) kind = 'BAGS';
  else if (/\b(pant|pants|trouser|trousers|skirt|short|shorts|jean|jeans)\b/.test(hay)) kind = 'BOTTOM';
  const category_path = audience === 'women' ? `WOMEN>${kind}` : audience === 'men' ? `MEN>${kind}` : '';
  return { audience, category_path };
}

export function titleTokens(title) {
  return [...new Set(String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length > 2 && !STOP.has(word)))];
}

export function titleSignature(title) {
  return titleTokens(title).sort().join(' ');
}

export function imageFilename(url) {
  const base = decodeURIComponent(String(url || '').split('?')[0].split('/').pop() || '');
  return base
    .toLowerCase()
    .replace(/\.(jpg|jpeg|png|webp|avif|gif)$/i, '')
    .replace(/_(grande|large|medium|small|compact|pico|icon|master|\d+x\d*)$/i, '')
    .replace(/_\d+$/i, '');
}

const GENERIC_IMAGE = new Set(['', 'image', 'img', 'product', 'placeholder', 'no-image', 'default']);

export function sameProduct(left, right) {
  const sigA = titleSignature(left.title);
  const sigB = titleSignature(right.title);
  if (sigA && sigA === sigB && titleTokens(left.title).length >= 3) return 'title';
  const fileA = imageFilename(left.image_url);
  const fileB = imageFilename(right.image_url);
  if (fileA && fileA === fileB && fileA.length >= 8 && !GENERIC_IMAGE.has(fileA)) return 'image';
  return '';
}

export function daysOld(createdAt, now) {
  const created = Date.parse(createdAt || '');
  if (!Number.isFinite(created)) return null;
  return (now - created) / 86400000;
}

// previous: { handles:Set, best: Map<handle, rank> } or null
export function signalsForProduct(product, { previous, now, rank, priceSignals = false }) {
  const out = [];
  const age = daysOld(product.created_at_shop, now);
  const fresh = age != null && age >= 0 && age <= 7;
  const seenBefore = previous?.handles?.has(product.handle);
  if (fresh && !seenBefore) {
    out.push({ kind: 'new_launch', score: 100, detail: 'Created in the last 7 days and not in the previous snapshot.' });
  }
  if (previous?.best && rank) {
    const before = previous.best.get(product.handle);
    if (!before) {
      out.push({
        kind: 'rank_jump',
        score: 40 + (fresh ? 50 : 0),
        detail: fresh
          ? `New best-seller at #${rank}, and it launched this week.`
          : `Entered the best-seller list at #${rank}.`,
      });
    } else if (before - rank >= 20) {
      out.push({
        kind: 'rank_jump',
        score: Math.min(80, before - rank) + (fresh ? 50 : 0),
        detail: `Rank moved from #${before} to #${rank}.`,
      });
    }
  }
  if (priceSignals && previous?.prices) {
    const old = previous.prices.get(product.handle);
    const next = Number(product.price);
    if (old != null && Number.isFinite(next) && next < old) {
      out.push({ kind: 'price_drop', score: 10, detail: `Price moved from ${old} to ${next}.` });
    }
    if (previous.available?.get(product.handle) === true && product.available === false) {
      out.push({ kind: 'sellout', score: 5, detail: 'No variant is available.' });
    }
  }
  return out;
}
