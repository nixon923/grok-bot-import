const DROP = [
  ['size_chart', 'Size chart.'],
  ['banner', 'Text banner.'],
  ['collage', 'Collage.'],
  ['watermark', 'Watermark.'],
  ['text_overlay', 'Text overlay.'],
];

function quality(image) {
  let score = Number(image.sharpness);
  if (!Number.isFinite(score)) score = 0;
  if (image.background === 'clean') score += 0.2;
  if (image.resolution_ok) score += 0.1;
  if (image.angle === 'front') score += 0.3;
  if (image.presentation === 'on-model') score += 0.15;
  if (image.presentation === 'flat-lay' && image.background === 'clean') score += 0.1;
  return score;
}

function byQuality(a, b) {
  return quality(b) - quality(a);
}

function colourKey(value) {
  return String(value || '').trim().toLowerCase();
}

function chooseVariant(images) {
  const groups = new Map();
  for (const image of images) {
    const key = colourKey(image.variant);
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(image);
    groups.set(key, group);
  }
  let bestKey = '';
  let bestSize = -1;
  let bestSharp = -1;
  for (const [key, group] of groups) {
    const sharp = Math.max(...group.map((image) => Number(image.sharpness) || 0));
    if (group.length > bestSize || (group.length === bestSize && sharp > bestSharp)) {
      bestKey = key;
      bestSize = group.length;
      bestSharp = sharp;
    }
  }
  return bestKey;
}

function bestOf(images, angle) {
  return images.filter((image) => image.angle === angle).sort(byQuality)[0] || null;
}

export function selectListingSet(images, { cap = 7 } = {}) {
  const limit = Math.max(1, Math.min(24, Number(cap) || 7));
  const dropped = [];
  const pool = [];
  const seen = new Set();
  for (const image of images || []) {
    const reasons = [];
    const hash = image.sha256 || image.id;
    if (hash && seen.has(hash)) reasons.push('Duplicate of an earlier image.');
    for (const [flag, reason] of DROP) {
      if (image[flag]) reasons.push(reason);
    }
    if (reasons.length) {
      dropped.push({ ...image, keep: false, role: '', reference: false, reasons });
      continue;
    }
    if (hash) seen.add(hash);
    pool.push(image);
  }

  const primary = chooseVariant(pool);
  const same = [];
  for (const image of pool) {
    const key = colourKey(image.variant);
    if (primary && key && key !== primary) {
      dropped.push({
        ...image,
        keep: false,
        role: '',
        reference: false,
        reasons: [`Other colour (${image.variant}). The set stays on one variant.`],
      });
    } else {
      same.push(image);
    }
  }

  const kept = [];
  const overflow = [];
  function take(image, role) {
    if (!image || kept.some((item) => item.id === image.id)) return;
    const reasons = [
      role === 'front' || role === 'side' || role === 'back'
        ? `${role} of the chosen variant.`
        : role === 'detail'
          ? 'Detail shot.'
          : 'Lifestyle shot.',
    ];
    if (kept.length >= limit) {
      overflow.push({ ...image, role, reasons });
      return;
    }
    kept.push({ ...image, keep: true, role, reference: false, reasons });
  }

  take(bestOf(same, 'front'), 'front');
  take(bestOf(same, 'side'), 'side');
  take(bestOf(same, 'back'), 'back');
  const details = same
    .filter((image) => image.angle === 'detail' || image.presentation === 'detail')
    .sort(byQuality)
    .slice(0, 3);
  for (const image of details) take(image, 'detail');
  take(same.filter((image) => image.presentation === 'lifestyle').sort(byQuality)[0], 'lifestyle');

  for (const image of overflow) {
    dropped.push({
      ...image,
      keep: false,
      reference: false,
      reasons: [`Over the listing cap of ${limit}.`],
    });
  }
  for (const image of same) {
    if (kept.some((item) => item.id === image.id) || dropped.some((item) => item.id === image.id)) continue;
    dropped.push({
      ...image,
      keep: false,
      role: '',
      reference: false,
      reasons: ['Not part of the 360, the detail set, or the one lifestyle frame.'],
    });
  }

  let reference = [...kept].sort(byQuality)[0] || null;
  if (reference) {
    const slot = kept.find((item) => item.id === reference.id);
    slot.reference = true;
    slot.reasons = [...slot.reasons, 'Best generation reference: sharpest clean view of this variant.'];
  } else {
    const usable = (images || []).filter((image) => !image.size_chart && !image.collage && !image.banner && !image.watermark);
    const fallback = [...usable].sort(byQuality)[0] || [...(images || [])].sort(byQuality)[0] || null;
    if (fallback) {
      const note = fallback.text_overlay
        ? 'Text overlay is fine as a generation reference. It stays out of the listing set.'
        : 'Only image left. Kept as the generation reference.';
      reference = { ...fallback, reference: true, reasons: [note] };
      const already = dropped.find((item) => item.id === fallback.id);
      if (already) {
        already.reference = true;
        already.reasons = [...(already.reasons || []), note];
      }
    }
  }

  return {
    kept,
    dropped,
    reference_id: reference?.id || '',
    reference,
    primary_variant: primary,
    cap: limit,
  };
}

export function applyKeepOverride(curation, imageId, keep) {
  const next = {
    ...curation,
    kept: [...(curation?.kept || [])],
    dropped: [...(curation?.dropped || [])],
    locked: true,
  };
  const all = [...next.kept, ...next.dropped];
  const item = all.find((image) => image.id === imageId);
  if (!item) throw new Error('That image is not on this card.');
  const copy = { ...item, keep: Boolean(keep), overridden: true };
  if (keep) {
    copy.reasons = ['Owner kept this image.'];
    next.dropped = next.dropped.filter((image) => image.id !== imageId);
    next.kept = [...next.kept.filter((image) => image.id !== imageId), copy];
  } else {
    copy.reasons = ['Owner dropped this image.'];
    copy.reference = false;
    next.kept = next.kept.filter((image) => image.id !== imageId);
    next.dropped = [...next.dropped.filter((image) => image.id !== imageId), copy];
    if (next.reference_id === imageId) next.reference_id = next.kept[0]?.id || '';
  }
  return next;
}
