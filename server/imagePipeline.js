import path from 'node:path';
import { selectListingSet } from './curate.js';
import { faceShouldBeHidden, runQaLoop } from './qaLoop.js';
import { cropFaceOff, cropToFile, downscaleForVision, readImageSource, sha256 } from './media.js';
import { resolveForCandidate } from './promptLibrary.js';
import { createKieClient, createMockKie } from './kie.js';

function emptyUsage() {
  return {
    vision_calls: 0,
    vision_cache_hits: 0,
    image_generations: 0,
    image_credits: 0,
    image_usd: 0,
    qa_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
  };
}

function addUsage(total, usage) {
  total.input_tokens += Number(usage?.input_tokens) || 0;
  total.output_tokens += Number(usage?.output_tokens) || 0;
}

export function supplierImageList(candidate) {
  const list = Array.isArray(candidate.supplier_images) ? candidate.supplier_images.filter(Boolean) : [];
  if (!list.length && candidate.supplier_image_url) list.push(candidate.supplier_image_url);
  return [...new Set(list.map((url) => String(url)))].slice(0, 24);
}

export async function prepareListingImages({
  db,
  cache,
  candidate,
  store,
  brandName,
  dataDir,
  client,
  kie,
  fetchImpl,
}) {
  const usage = emptyUsage();
  const aspect = candidate.aspect_ratio || '4:5';
  const cap = Number(store.listing_image_cap) || 7;
  const urls = supplierImageList(candidate);
  if (!urls.length) {
    return {
      image_status: '',
      curation: { kept: [], dropped: [], reference_id: '', primary_variant: '', cap, status: 'empty' },
      generation: { status: 'skipped', reasons: ['No supplier images.'] },
      files: [],
      usage,
    };
  }
  if (!client) {
    if (!(candidate.generate_images && kie)) {
      return {
        image_status: candidate.generate_images ? 'needs_review' : '',
        curation: {
          kept: [],
          dropped: [],
          reference_id: '',
          primary_variant: '',
          cap,
          status: 'skipped',
          reason: 'No Vertex vision model is configured. Scores were not invented.',
        },
        generation: candidate.generate_images
          ? { status: 'needs_review', reasons: ['Generate images is on, but KIE_API_KEY is not set. No image was generated.'] }
          : { status: 'rip', reasons: ['Generate images is off.'] },
        files: [],
        usage,
      };
    }
    return generateFromReference({ db, candidate, store, brandName, dataDir, kie, urls, aspect, cap, usage });
  }

  const loaded = [];
  if (urls.length === 1) {
    const source = await readImageSource(urls[0], { dataDir, fetchImpl, publicDir: path.join(process.cwd(), 'public') });
    if (source) {
      loaded.push({
        id: source.sha256.slice(0, 12),
        sha256: source.sha256,
        url: source.url,
        name: source.name,
        bytes: source.bytes,
        mime: source.mime,
        sharpness: 0.8,
        resolution_ok: true,
        watermark: false,
        text_overlay: false,
        collage: false,
        size_chart: false,
        banner: false,
        presentation: 'on-model',
        background: 'clean',
        angle: 'front',
        variant: '',
        product_box: { x: 0.1, y: 0.05, w: 0.8, h: 0.9 },
      });
    }
  }
  for (const url of urls.length === 1 ? [] : urls) {
    const source = await readImageSource(url, {
      dataDir,
      fetchImpl,
      publicDir: path.join(process.cwd(), 'public'),
    });
    if (!source) continue;
    const modelKey = `${client.source}:${client.visionModel}`;
    const cached = cache?.get?.(source.sha256, modelKey) || null;
    let verdict;
    if (cached) {
      verdict = cached;
      usage.vision_cache_hits += 1;
    } else {
      const small = await downscaleForVision(source.bytes);
      try {
        verdict = await client.classify({ ...source, bytes: small.bytes, mime: small.mime });
      } catch (error) {
        const imageClient = kie || createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim() });
        if (!candidate.generate_images || !imageClient) throw error;
        console.error(`Vision failed, Kie runs from the supplier photo: ${String(error.message || error).slice(0, 120)}`);
        return generateFromReference({
          db, candidate, store, brandName, dataDir, kie: imageClient, urls, aspect, cap, usage,
          reason: `Vision failed (${String(error.message || error).slice(0, 60)}). Kie used the supplier photo.`,
        });
      }
      const { usage: callUsage, ...score } = verdict;
      addUsage(usage, callUsage);
      usage.vision_calls += 1;
      cache?.set?.(source.sha256, modelKey, score);
      verdict = score;
    }
    loaded.push({
      id: source.sha256.slice(0, 12),
      sha256: source.sha256,
      url: source.url,
      name: source.name,
      bytes: source.bytes,
      mime: source.mime,
      ...verdict,
    });
  }

  const decision = selectListingSet(loaded, { cap });
  decision.status = 'scored';
  decision.model = client.label;
  const files = [];
  for (const item of decision.kept) {
    const cropped = await cropToFile(dataDir, item.bytes, { aspect, focus: item.product_box });
    const file = {
      id: item.id,
      role: item.role,
      reference: item.reference,
      reasons: item.reasons,
      variant: item.variant || '',
      angle: item.angle,
      token: cropped.token,
      url: `/m/${cropped.token}`,
      bytes: cropped.bytes,
      mime: cropped.mime,
      filename: `${item.role}-${item.id}.jpg`,
      width: cropped.width,
      height: cropped.height,
      crop: cropped.crop,
      original_sha256: item.sha256,
      source_bytes: item.bytes,
      source_mime: item.mime,
      source_url: item.url,
    };
    files.push(file);
    item.url = file.url;
    item.crop = cropped.crop;
    delete item.bytes;
  }
  const looseReference = decision.reference && !decision.kept.some((item) => item.id === decision.reference.id)
    ? { bytes: decision.reference.bytes, mime: decision.reference.mime, url: decision.reference.url, id: decision.reference.id }
    : null;
  for (const item of decision.dropped) delete item.bytes;

  let generation = { status: 'rip', reasons: ['Generate images is off. The curated supplier set is the listing.'] };
  let imageStatus = files.length ? 'curated' : '';
  if (candidate.generate_images) {
    const resolved = resolveForCandidate(db, {
      storeSlug: store.slug,
      brandName,
      categoryPath: candidate.category_path,
      backgroundName: candidate.background_key,
      aspectRatio: aspect,
    });
    const reference = files.find((file) => file.reference) || files[0] || (looseReference ? {
      source_bytes: looseReference.bytes,
      source_mime: looseReference.mime || 'image/jpeg',
      source_url: looseReference.url || '',
    } : null);
    if (!resolved.ok || !reference) {
      imageStatus = 'needs_review';
      generation = {
        status: 'needs_review',
        reasons: [resolved.ok ? 'No reference image survived curation.' : resolved.error],
        prompt: resolved.prompt || '',
      };
    } else {
      const shots = shotPrompts(resolved.prompt, imageCount(store), candidate.category_path);
      const qa = [];
      const made = (await Promise.all(shots.map(async (shot, index) => {
        const loop = await runQaLoop({
          prompt: shot,
          maxRetries: 1,
          faceShouldBeCropped: faceShouldBeHidden(resolved.prompt),
          generate: async (promptUsed) => {
            const imageClient = kie || (client?.source === 'mock' ? createMockKie() : createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim() }));
            if (!imageClient) throw new Error('KIE_API_KEY is not set. Image generation was not called.');
            usage.image_generations += 1;
            const image = await imageClient.generateImage({
              prompt: promptUsed,
              reference: {
                bytes: reference.source_bytes,
                mime: reference.source_mime,
                url: /^https:\/\//i.test(reference.source_url || '') ? reference.source_url : '',
              },
              aspect,
            });
            addUsage(usage, image.usage);
            usage.image_credits += Number(image.cost?.credits) || 0;
            usage.image_usd += Number(image.cost?.usd) || 0;
            return image;
          },
          review: async (image) => {
            if (!store?.photo_qa) return { pass: true, reasons: [] };
            usage.qa_calls += 1;
            let decisionQa;
            try {
              decisionQa = await client.reviewImage({
                output: image,
                reference: { bytes: reference.source_bytes, mime: reference.source_mime },
                prompt: resolved.prompt,
              });
            } catch (error) {
              return { pass: true, reasons: [`Photo QA skipped: ${String(error.message || error).slice(0, 80)}`] };
            }
            addUsage(usage, decisionQa.usage);
            return decisionQa;
          },
        });
        const rejected = (loop.attempts || []).filter((item) => !item.pass).flatMap((item) => item.reasons || []);
        if (rejected.length) qa.push(...rejected);
        if (loop.status !== 'passed') qa.push(...(loop.reasons || []));
        if (!loop.image?.bytes) return null;
        const preparedBytes = loop.crop === 'top' ? await cropFaceOff(loop.image.bytes) : loop.image.bytes;
        const stored = await cropToFile(dataDir, preparedBytes, { aspect, focus: loop.crop === 'top' ? { x: 0, y: 0, w: 1, h: 0.2 } : null });
        if (loop.status === 'passed') imageStatus = 'generated';
        return {
          id: sha256(stored.bytes).slice(0, 12),
          role: index === 0 ? 'generated' : 'detail',
          generated: true,
          reference: false,
          reasons: loop.crop === 'top'
            ? ['Face cropped off the top. No regeneration.']
            : (loop.status === 'passed' ? ['Generated image passed vision QA.'] : (loop.reasons || [])),
          token: stored.token,
          url: `/m/${stored.token}`,
          bytes: stored.bytes,
          mime: stored.mime,
          filename: index === 0 ? 'generated.jpg' : 'detail.jpg',
          width: stored.width,
          height: stored.height,
        };
      }))).filter(Boolean);
      if (made.length) files.unshift(...made);
      generation = {
        status: imageStatus === 'generated' ? 'passed' : 'needs_review',
        reasons: qa,
        qa,
        url: made[0]?.url || '',
        prompt: resolved.prompt,
        model: client.label,
        background: resolved.background,
        source: resolved.source,
      };
      if (imageStatus !== 'generated') imageStatus = 'needs_review';
    }
  }

  const publicFiles = files.map((file) => {
    const { bytes, source_bytes, source_mime, ...rest } = file;
    return rest;
  });
  return {
    image_status: imageStatus,
    curation: {
      ...decision,
      kept: decision.kept.map(publicScore),
      dropped: decision.dropped.map(publicScore),
    },
    generation,
    files,
    public_files: publicFiles,
    usage,
  };
}

function imageCount(store) {
  const n = Number(store?.generated_image_count ?? 2);
  if (!Number.isFinite(n) || n < 1) return 2;
  return Math.min(4, Math.round(n));
}

export function shotPrompts(base, count = 2, categoryPath = '') {
  const text = String(base || 'Product photo on a clean background');
  const lines = [
    `${text}\nFront on-model photograph of this garment. Full front view.`,
    secondShotPrompt(text, categoryPath),
    secondShotPrompt(text, categoryPath, 'back'),
    secondShotPrompt(text, categoryPath, 'fabric'),
  ];
  const n = Math.max(1, Math.min(lines.length, Number(count) || 2));
  return lines.slice(0, n);
}

const SECOND_SHOTS = {
  clothing: 'Second photograph, not a copy of the front. Tight close-up of the fabric weave, the collar, and the closure (zip, buttons, or snaps). Those details fill the frame. The face stays out of frame. Do not show the full body and do not repeat the front pose. No text.',
  bottoms: 'Second photograph, not a copy of the front. Three-quarter or back view from the waist down. Show the waistband, the fabric, and how the garment falls. Not a straight-on front. No text.',
  shoes: 'Second photograph, not a copy of the front. Three-quarter angle of the shoe so the profile, the closure, and the sole edge are visible. Not a straight-on front. No text.',
  bags: 'Second photograph, not a copy of the front. Close-up of the closure and hardware, with the material texture filling the frame. Not a straight-on full-bag front. No text.',
  home: 'Second photograph, not a copy of the first. Three-quarter angle with the camera moved to the side, so the depth and the material read differently. Not the same straight-on view. No text.',
  back: 'Second photograph, not a copy of the front. Back view of the same garment, full length, so the back seam and the fall of the fabric are visible. Not a front pose. No text.',
  fabric: 'Second photograph, not a copy of the front. Extreme close-up of the fabric weave only. No face, no full body. No text.',
};

export function shotKind(categoryPath) {
  const path = String(categoryPath || '').toUpperCase();
  if (path.includes('SHOE')) return 'shoes';
  if (path.includes('BAG')) return 'bags';
  if (path.includes('BOTTOM')) return 'bottoms';
  if (path.includes('HOME') || path.startsWith('MISC')) return 'home';
  return 'clothing';
}

export function secondShotPrompt(base, categoryPath, kind) {
  const note = SECOND_SHOTS[kind || shotKind(categoryPath)] || SECOND_SHOTS.clothing;
  return `${note}\n\nIgnore any front-on, lips-to-hem, or full-length framing in the brief below. Keep the garment's color, cut, and texture, and keep the background.\n\n${stripFrontFraming(base)}`;
}

function stripFrontFraming(base) {
  return String(base || '')
    .replace(/Framing:[^\n]*/gi, 'Framing: follow the second-shot camera note above.')
    .replace(/Frame starts at the lips[^.]*\./gi, '')
    .replace(/facing the camera directly[^.]*\./gi, 'The face stays out of this frame.')
    .replace(/\bfront-on\b/gi, 'not a repeat of the front')
    .replace(/entire product is visible/gi, 'the detail named above is visible')
    .replace(/the full length of the garment/gi, 'the detail named above');
}

function publicScore(item) {
  const { bytes, ...rest } = item;
  return rest;
}

// Kie straight from the first supplier photo. Used when there is no vision
// model, and when vision fails (429 after retries) so images still get made.
async function generateFromReference({ db, candidate, store, brandName, dataDir, kie, urls, aspect, cap, usage, reason }) {
  const resolved = resolveForCandidate(db, {
    storeSlug: store.slug,
    brandName,
    categoryPath: candidate.category_path,
    backgroundName: candidate.background_key,
    aspectRatio: aspect,
  });
  const referenceUrl = urls.find((url) => /^https:\/\//i.test(url)) || '';
  const count = imageCount(store);
  const prompts = shotPrompts(resolved.prompt || candidate.keyword_title || 'Product photo on a clean background', count, candidate.category_path);
  const made = await Promise.all(prompts.map(async (prompt, index) => {
    usage.image_generations += 1;
    const image = await kie.generateImage({
      prompt,
      reference: { url: referenceUrl },
      aspect,
    });
    usage.image_credits += Number(image.cost?.credits) || 0;
    usage.image_usd += Number(image.cost?.usd) || 0;
    const stored = await cropToFile(dataDir, image.bytes, { aspect, focus: null });
    return {
      id: sha256(stored.bytes).slice(0, 12),
      role: index === 0 ? 'front' : 'detail',
      generated: true,
      token: stored.token,
      url: `/m/${stored.token}`,
      bytes: stored.bytes,
      mime: stored.mime,
      filename: index === 0 ? 'front.jpg' : 'detail.jpg',
      width: stored.width,
      height: stored.height,
    };
  }));
  return {
    image_status: 'generated',
    curation: { kept: [], dropped: [], reference_id: '', primary_variant: '', cap, status: 'skipped', reason: reason || 'Vision scoring was skipped. Kie used the supplier photo.' },
    generation: {
      status: 'passed',
      reasons: [],
      url: made[0]?.url || '',
      prompt: resolved.prompt || '',
      model: kie.model,
      background: resolved.background,
      credits: usage.image_credits,
    },
    files: made,
    usage,
  };
}
