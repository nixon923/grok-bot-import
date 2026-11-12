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
    const resolved = resolveForCandidate(db, {
      storeSlug: store.slug,
      brandName,
      categoryPath: candidate.category_path,
      backgroundName: candidate.background_key,
      aspectRatio: aspect,
    });
    const referenceUrl = urls.find((url) => /^https:\/\//i.test(url)) || '';
    const count = imageCount(store);
    const prompts = shotPrompts(resolved.prompt || candidate.keyword_title || 'Product photo on a clean background', count);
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
      curation: { kept: [], dropped: [], reference_id: '', primary_variant: '', cap, status: 'skipped', reason: 'Vision scoring was skipped. Kie used the supplier photo.' },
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
      verdict = await client.classify({ ...source, bytes: small.bytes, mime: small.mime });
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
      const shots = shotPrompts(resolved.prompt, imageCount(store));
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
            usage.qa_calls += 1;
            const decisionQa = await client.reviewImage({
              output: image,
              reference: { bytes: reference.source_bytes, mime: reference.source_mime },
              prompt: resolved.prompt,
            });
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

function shotPrompts(base, count = 2) {
  const text = String(base || 'Product photo on a clean background');
  const lines = [
    `${text}\nFront on-model photograph of this garment.`,
    `${text}\nDetail or alternate angle of the same garment. No text.`,
    `${text}\nThree-quarter angle of the same garment. No text.`,
    `${text}\nClose detail of the fabric. No text.`,
  ];
  const n = Math.max(1, Math.min(lines.length, Number(count) || 2));
  return lines.slice(0, n);
}

function publicScore(item) {
  const { bytes, ...rest } = item;
  return rest;
}
