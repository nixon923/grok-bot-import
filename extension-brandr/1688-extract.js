/**
 * shared/1688-extract.js — single source of truth for 1688 in-browser scraping.
 * Loaded before extension content scripts; exposes window.Extract1688.
 */
(function (global) {
  'use strict';

  const CONTEXT_POLL_MS = 50;
  const CONTEXT_POLL_MAX_MS = 400;
  const MIN_DESC_URLS = 3;
  /** Soft target for retries — enrichment always runs even when already above this. */
  const TARGET_DESC_URLS = 10;
  const MAX_DESC_URLS = 80;
  const DESC_DOM_TIMEOUT_MS = 1500;
  const DESC_SCROLL_MAX_MS = 8000;

  const MATERIAL_KEYS = [
    'fabric name',
    'main fabric composition',
    'main fabric component 2',
    'main fabric composition content',
    'content of main fabric components',
    'main fabric component 2 content',
    'high heels',
    'heel height',
    '跟高'
  ];

  const MATERIAL_SKIP_VALUES = new Set(['no', 'is', 'yes', 'other']);

  const DEFAULT_RULES = {
    version: 1,
    gallerySelectors: [
      '.od-gallery-list img',
      '.ant-image-img.preview-img',
      '.od-gallery-preview img'
    ],
    colorSelector: '.sku-filter-button .label-name',
    sizeSelector: '.module-od-sku .item-label, .sku-item-wrapper .item-label',
    descriptionTabSelectors: [
      '[data-tab-key="detail"]',
      '[data-spm-anchor-id*="detail"]',
      '[class*="detail-tab"]',
      'button[class*="detail"]'
    ],
    descriptionImageSelectors: [
      '#desc-lazyload-container img',
      '[class*="detail-desc"] img',
      '[id*="detail"] img[src*="alicdn"]',
      '.detail-content img',
      'v-detail-c img'
    ],
    imageUrlBlocklist: [
      '/imgextra/',
      '/sys/common/',
      '/icon/',
      '/badge/',
      '/credit/',
      '/service/',
      '/marketing/',
      '/trust/',
      '/guarantee/'
    ],
    blockedImageUrls: [],
    blockedImagePatterns: [],
    minImageDimension: 120,
    titleSelectors: ['.d-title', '.mod-detail-title', '.subject', 'h1']
  };

  const SIZE_URL_PATTERNS = [
    /\.220x220\./i, /\.310x310\./i, /\.56x56\./i, /\.64x64\./i,
    /\.100x100\./i, /\.150x150\./i, /\.200x200\./i, /\.300x300\./i,
    /_220x220/i, /_310x310/i, /_56x56/i, /_64x64/i, /_100x100/i,
    /_b\.jpg/i, /_sum\.jpg/i, /\.summ\.jpg/i, /\.search\.jpg/i,
    /_small/i, /_thumb/i, /_mini/i, /_preview/i
  ];

  const EXCLUDE_URL_PATTERNS = [
    /no[_-]?photo/i, /no[_-]?image/i, /placeholder/i, /default.*\.(jpg|png)/i,
    /icon/i, /logo/i, /avatar/i, /badge/i, /review/i, /comment/i,
    /user/i, /profile/i, /related/i, /recommend/i, /list--item/i,
    /thumbnail/i, /feedback/i, /customer/i, /slider-card/i,
    /bull/i, /composite/i, /collage/i, /\/2020\/\d+\/\d+\//i
  ];

  const VARIANT_LABEL_BLOCK = /^(颜色|尺码|color|size|规格|款式)$/i;

  function mergeRules(custom) {
    if (!custom || typeof custom !== 'object') return { ...DEFAULT_RULES, blockedImageUrls: [], blockedImagePatterns: [] };
    return {
      ...DEFAULT_RULES,
      ...custom,
      gallerySelectors: custom.gallerySelectors || DEFAULT_RULES.gallerySelectors,
      descriptionImageSelectors: custom.descriptionImageSelectors || DEFAULT_RULES.descriptionImageSelectors,
      imageUrlBlocklist: [
        ...DEFAULT_RULES.imageUrlBlocklist,
        ...(Array.isArray(custom.imageUrlBlocklist) ? custom.imageUrlBlocklist : [])
      ],
      blockedImageUrls: Array.isArray(custom.blockedImageUrls) ? [...custom.blockedImageUrls] : [],
      blockedImagePatterns: [
        ...(Array.isArray(custom.blockedImagePatterns) ? custom.blockedImagePatterns : [])
      ]
    };
  }

  function isUrlBlocked(url, rules) {
    if (!url || !rules) return false;
    const norm = normalize1688ImageUrl(url) || url;
    const blocked = rules.blockedImageUrls || [];
    if (blocked.some((u) => u === norm || u === url || norm.includes(u) || u.includes(norm))) return true;
    const patterns = [
      ...(rules.imageUrlBlocklist || []),
      ...(rules.blockedImagePatterns || [])
    ];
    return patterns.some((frag) => frag && norm.includes(frag));
  }

  function is1688CdnUrl(url) {
    return typeof url === 'string' && /alicdn\.com|1688img\.com|tmall\.com/i.test(url);
  }

  function normalize1688ImageUrl(u) {
    if (!u || typeof u !== 'string') return null;
    const s = u.trim();
    if (!s) return null;
    let out = s.startsWith('//') ? `https:${s}` : s;
    out = out.replace(/_(sum|b|220x220|310x310)\./i, '.').replace(/\?.*$/, '');
    return out;
  }

  function isFullSized1688Image(url, rules, opts) {
    if (!url || !is1688CdnUrl(url)) return false;
    if (isUrlBlocked(url, rules)) return false;
    const allowNonIbank = opts && opts.allowNonIbank;
    if (SIZE_URL_PATTERNS.some((p) => p.test(url))) return false;
    const blocklist = (rules && rules.imageUrlBlocklist) || DEFAULT_RULES.imageUrlBlocklist;
    if (blocklist.some((frag) => url.includes(frag))) return false;
    if (EXCLUDE_URL_PATTERNS.some((p) => p.test(url))) return false;
    if (!allowNonIbank && /cbu01\.alicdn\.com/i.test(url) && !/\/ibank\//i.test(url) && !/\/img\/ibank\//i.test(url)) {
      if (/\/imgextra\//i.test(url)) return false;
    }
    return true;
  }

  function isDescriptionImage(url, rules) {
    if (!url || !is1688CdnUrl(url)) return false;
    if (isUrlBlocked(url, rules)) return false;
    const blocklist = (rules && rules.imageUrlBlocklist) || DEFAULT_RULES.imageUrlBlocklist;
    if (blocklist.some((frag) => url.includes(frag))) return false;
    if (SIZE_URL_PATTERNS.some((p) => p.test(url))) return false;
    if (/icon|logo|avatar|badge|thumb/i.test(url)) return false;
    return url.length >= 30;
  }

  const LAZY_SRC_ATTRS = [
    'src',
    'data-src',
    'data-original',
    'data-lazy-src',
    'data-lazyload-src',
    'data-ks-lazyload',
    'data-lazy',
    'data-lazyload',
  ];

  function urlsFromSrcset(value) {
    if (!value) return [];
    return String(value)
      .split(',')
      .map((part) => part.trim().split(/\s+/)[0])
      .filter(Boolean);
  }

  function imageUrlsFromElement(img) {
    if (!img) return [];
    const urls = [];
    const attr = (name) => {
      try {
        return (img.getAttribute && img.getAttribute(name)) || img[name] || '';
      } catch (_) {
        return '';
      }
    };
    for (const name of LAZY_SRC_ATTRS) {
      const v = attr(name);
      if (v && typeof v === 'string') urls.push(v);
    }
    urls.push(...urlsFromSrcset(attr('srcset')));
    urls.push(...urlsFromSrcset(attr('data-srcset')));
    return urls.filter(Boolean);
  }

  function vn() {
    return global.VariantNormalize1688 || null;
  }

  function isInvalidVariantLabel(name) {
    if (!name || name.length < 1) return true;
    if (VARIANT_LABEL_BLOCK.test(name)) return true;
    if (/登录|选择|展开|全部|好评|差评|¥|库存/.test(name)) return true;
    return false;
  }

  // Junk-looking variants are kept but flagged so the dock can pre-uncheck them.
  function isSuspectVariantName(name) {
    const V = vn();
    return !!(V && V.isJunkVariantName && V.isJunkVariantName(name));
  }

  function detectLoginWall() {
    const href = location.href || '';
    if (/login|passport|verify|auth/i.test(href)) return true;
    const bodyText = document.body?.innerText || '';
    if (/登录.*(规格|查看|全部)|Login to view all specifications/i.test(bodyText)) return true;
    const loginEls = document.querySelectorAll('[class*="login"],[href*="login.alibaba"]');
    const ctx = global.window?.context?.result?.data;
    const title = document.querySelector('.d-title,.subject,h1')?.textContent?.trim() || '';
    if (loginEls.length > 3 && !ctx && (!title || title.length < 3)) return true;
    return false;
  }

  function has1688ContextReady() {
    const ctx = global.window?.context?.result?.data;
    if (ctx) return true;
    if (global.window?.__INIT_DATA__?.skuModel) return true;
    if ((global.window?.__SI_CAPTURED_RESPONSES__ || []).length > 0) return true;
    const pieceList =
      global.window?.context?.result?.data?.productPackInfo?.fields?.pieceWeightScale
        ?.pieceWeightScaleInfo;
    if (Array.isArray(pieceList) && pieceList.length > 0) return true;
    return false;
  }

  function extractSpuCode(ctxData) {
    const fromCtx =
      ctxData?.Root?.fields?.dataJson?.tempModel?.offerId ||
      ctxData?.shippingServices?.fields?.deliveryLimitTimeModel?.offerId;
    if (fromCtx != null && String(fromCtx).trim()) return String(fromCtx).trim();
    const m = (global.location?.href || '').match(/offer\/(\d+)/);
    return m ? m[1] : null;
  }

  function contextFromCaptures() {
    const captures = global.window?.__SI_CAPTURED_RESPONSES__ || [];
    for (let i = captures.length - 1; i >= 0; i--) {
      const data = captures[i]?.data;
      if (!data || typeof data !== 'object') continue;
      if (data.result?.data?.Root) return data.result.data;
      if (data.result?.data) return data.result.data;
      if (data.data?.Root) return data.data;
      if (data.Root) return data;
    }
    return null;
  }

  function get1688ContextSync() {
    const fromWindow = global.window?.context?.result?.data;
    if (fromWindow) return fromWindow;
    const fromScripts = parseContextFromScripts();
    if (fromScripts) return fromScripts;
    return contextFromCaptures();
  }

  function waitFor1688Context(maxMs) {
    const limit = maxMs != null ? maxMs : CONTEXT_POLL_MAX_MS;
    return new Promise((resolve) => {
      const start = Date.now();
      function check() {
        if (get1688ContextSync() || has1688ContextReady()) {
          resolve(true);
          return;
        }
        if (Date.now() - start >= limit) {
          resolve(!!get1688ContextSync());
          return;
        }
        setTimeout(check, CONTEXT_POLL_MS);
      }
      check();
    });
  }

  function poll1688() {
    return waitFor1688Context(CONTEXT_POLL_MAX_MS);
  }

  function waitForElement(root, selector, timeoutMs) {
    const scope = root && root.querySelector ? root : document;
    const limit = timeoutMs != null ? timeoutMs : DESC_DOM_TIMEOUT_MS;
    return new Promise((resolve) => {
      try {
        if (scope.querySelector(selector)) {
          resolve(true);
          return;
        }
      } catch (_) {
        resolve(false);
        return;
      }
      let observer;
      const timer = setTimeout(() => {
        if (observer) observer.disconnect();
        resolve(false);
      }, limit);
      try {
        observer = new MutationObserver(() => {
          try {
            if (scope.querySelector(selector)) {
              clearTimeout(timer);
              observer.disconnect();
              resolve(true);
            }
          } catch (_) {}
        });
        observer.observe(scope === document ? document.body : scope, {
          childList: true,
          subtree: true
        });
      } catch (_) {
        clearTimeout(timer);
        resolve(false);
      }
    });
  }

  function deepWalk(obj, depth, visited, result, maxDepth) {
    if (!obj || depth > (maxDepth || 14) || typeof obj !== 'object') return;
    if (visited.has(obj)) return;
    visited.add(obj);
    if (obj.skuModel && !result.skuModel) result.skuModel = obj.skuModel;
    if (obj.skuProps && !result.skuProps) result.skuProps = obj.skuProps;
    if (obj.skuInfoMap && !result.skuInfoMap) result.skuInfoMap = obj.skuInfoMap;
    if (obj.offerImgList && !result.offerImgList) result.offerImgList = obj.offerImgList;
    if (obj.imageList && !result.imageList) result.imageList = obj.imageList;
    if (obj.descContent && !result.descContent) result.descContent = obj.descContent;
    if (obj.pieceWeightScale && !result.pieceWeightScale) result.pieceWeightScale = obj.pieceWeightScale;
    if (obj.pieceWeightScaleInfo && !result.pieceWeightScaleInfo) {
      result.pieceWeightScaleInfo = obj.pieceWeightScaleInfo;
    }
    if (obj.description && typeof obj.description === 'string' && !result.descriptionHtml) {
      result.descriptionHtml = obj.description;
    }
    const keys = ['detailUrl', 'offerDetail', 'detailImages', 'detailImageList', 'descImages'];
    keys.forEach((k) => {
      if (obj[k] && !result[k]) result[k] = obj[k];
    });
    if (Array.isArray(obj)) {
      obj.forEach((item) => deepWalk(item, depth + 1, visited, result, maxDepth));
      return;
    }
    Object.values(obj).forEach((v) => deepWalk(v, depth + 1, visited, result, maxDepth));
  }

  function getCaptures() {
    const result = {};
    const visited = new WeakSet();
    for (const c of global.window?.__SI_CAPTURED_RESPONSES__ || []) {
      if (c.data) deepWalk(c.data, 0, visited, result);
    }
    return result;
  }

  function scanScriptsForWalked() {
    const result = {};
    const visited = new WeakSet();
    try {
      document.querySelectorAll('script').forEach((script) => {
        const t = script.textContent || '';
        if (!t.includes('skuModel') && !t.includes('skuProps') && !t.includes('pieceWeightScale')) return;
        const m = t.match(/\{[\s\S]{200,120000}?"skuModel"[\s\S]{0,80000}?\}/);
        if (!m) return;
        try {
          deepWalk(JSON.parse(m[0]), 0, visited, result, 12);
        } catch (_) {}
      });
    } catch (_) {}
    return result;
  }

  function extractBalancedObject(text, openIndex) {
    if (!text || text[openIndex] !== '{') return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    let quote = '';
    for (let i = openIndex; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escape) {
          escape = false;
          continue;
        }
        if (ch === '\\') {
          escape = true;
          continue;
        }
        if (ch === quote) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        quote = ch;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return text.slice(openIndex, i + 1);
      }
    }
    return null;
  }

  function parseContextFromScripts() {
    const re = /window\.context\s*=\s*\(function\s*\(\s*b\s*,\s*d\s*\)\s*\{/;
    try {
      for (const script of document.querySelectorAll('script')) {
        const t = script.textContent || '';
        const m = t.match(re);
        if (!m) continue;
        const invokeStart = t.indexOf('})(', m.index);
        if (invokeStart < 0) continue;
        const parenOpen = invokeStart + 2;
        let depth = 0;
        let argStart = -1;
        for (let i = parenOpen + 1; i < t.length; i++) {
          const ch = t[i];
          if (ch === '(') depth++;
          else if (ch === ')') {
            if (depth === 0) break;
            depth--;
          } else if (ch === ',' && depth === 0) {
            let j = i + 1;
            while (j < t.length && /\s/.test(t[j])) j++;
            if (t[j] === '{') {
              argStart = j;
              break;
            }
          }
        }
        if (argStart < 0) continue;
        let raw = extractBalancedObject(t, argStart);
        if (!raw) continue;
        raw = raw.replace(/(?<=[{,])(\d+)(?=:)/g, '"$1"');
        try {
          const parsed = JSON.parse(raw);
          if (parsed?.result?.data) return parsed.result.data;
          if (parsed?.data) return parsed.data;
        } catch (_) {}
      }
    } catch (_) {}
    return null;
  }

  function decodeSkuMapKey(label) {
    const V = vn();
    if (V && V.decodeSkuMapKey) return V.decodeSkuMapKey(label);
    return String(label)
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&');
  }

  function buildVariantPricesStockFromSkuInfoMap(skuInfoMap, skuProps) {
    const V = vn();
    if (V && V.buildNormalizedSkuLookup && skuProps && skuProps.length) {
      return V.buildNormalizedSkuLookup(skuInfoMap, skuProps);
    }
    const variantPricesStock = {};
    Object.keys(skuInfoMap || {}).forEach((label) => {
      if (label === '$ref') return;
      const info = skuInfoMap[label];
      if (!info) return;
      const decoded = decodeSkuMapKey(label);
      const entry = {
        skuCode: info.skuId != null ? String(info.skuId) : null,
        price: info.price != null ? String(info.price) : null,
        inventory: info.canBookCount != null ? Number(info.canBookCount) : null
      };
      variantPricesStock[decoded] = entry;
    });
    return variantPricesStock;
  }

  function getDisplayPrice(ctxData) {
    const p = ctxData?.mainPrice?.fields?.priceModel?.currentPrices?.[0]?.price;
    return p != null ? String(p) : null;
  }

  function getSkuWeightMap(ctxData) {
    const w = ctxData?.shippingServices?.fields?.freightInfo?.skuWeight;
    return w && typeof w === 'object' ? w : {};
  }

  function buildSkuIdIndex(ctxData, walked) {
    const byId = {};
    collectSkuInfoMaps(ctxData, walked).forEach((skuInfoMap) => {
      Object.keys(skuInfoMap).forEach((mapLabel) => {
        if (mapLabel === '$ref') return;
        const info = skuInfoMap[mapLabel];
        if (!info || info.skuId == null) return;
        const sid = String(info.skuId);
        if (!byId[sid]) {
          byId[sid] = {
            canBookCount: info.canBookCount != null ? Number(info.canBookCount) : null,
            price: info.price != null ? String(info.price) : null,
            label: decodeSkuMapKey(mapLabel)
          };
        }
      });
    });
    return byId;
  }

  function findDetailUrl(ctxData, walked) {
    if (walked?.detailUrl && typeof walked.detailUrl === 'string') return walked.detailUrl;
    try {
      const root = ctxData?.Root?.fields?.dataJson || {};
      if (root.detailUrl) return root.detailUrl;
      const modules = [ctxData?.description?.fields, ctxData?.offerDetail?.fields, ctxData?.detail?.fields];
      for (const m of modules) {
        if (m?.detailUrl) return m.detailUrl;
      }
    } catch (_) {}
    return null;
  }

  async function fetchDetailUrlHtml(detailUrl) {
    if (!detailUrl || typeof detailUrl !== 'string') return null;
    let url = detailUrl.trim();
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:/i.test(url)) return null;
    try {
      const res = await fetch(url, { credentials: 'include', mode: 'cors' });
      if (!res.ok) return null;
      return await res.text();
    } catch (_) {
      return null;
    }
  }

  async function fetchDetailUrlImages(detailUrl, addDescFn, rules) {
    const html = await fetchDetailUrlHtml(detailUrl);
    if (html) extractImagesFromHtml(html, addDescFn, rules);
    return html;
  }

  function cleanAttrValue(v) {
    return String(v || '')
      .trim()
      .replace(/^([A-Za-z\s\-\/]+)\d$/, '$1')
      .trim();
  }

  function scrapeAttributes() {
    const attrs = {};
    try {
      document.querySelectorAll('.ant-descriptions-row').forEach((row) => {
        const label = row.querySelector('.ant-descriptions-item-label span')?.textContent?.trim();
        const value = row.querySelector('.field-value')?.textContent?.trim();
        if (label && value) attrs[label] = value;
      });
    } catch (_) {}
    return attrs;
  }

  function extractMaterial(rawAttrs) {
    const result = {};
    for (const [label, value] of Object.entries(rawAttrs || {})) {
      const l = label.toLowerCase();
      if (!MATERIAL_KEYS.some((k) => l === k || l.startsWith(k))) continue;
      const cleaned = cleanAttrValue(value);
      if (cleaned && !MATERIAL_SKIP_VALUES.has(cleaned.toLowerCase())) {
        result[label] = cleaned;
      }
    }
    return result;
  }

  function extractCogsFromContext(ctxData) {
    const ship = ctxData?.shippingServices?.fields || {};
    const isFreeShipping = !!ship.postFree;
    let domesticShippingRMB = null;
    if (ship.postFeeValue != null && ship.postFeeValue !== '') {
      const n = parseFloat(String(ship.postFeeValue));
      if (Number.isFinite(n)) domesticShippingRMB = isFreeShipping ? 0 : n;
    }
    const priceRaw = ctxData?.mainPrice?.fields?.priceModel?.currentPrices?.[0]?.price;
    let unitPriceRMB = null;
    if (priceRaw != null && priceRaw !== '') {
      const n = parseFloat(String(priceRaw));
      if (Number.isFinite(n)) unitPriceRMB = n;
    }
    return { unitPriceRMB, domesticShippingRMB, isFreeShipping };
  }

  function extractDeliveryFromContext(ctxData) {
    const ship = ctxData?.shippingServices?.fields || {};
    const deliveryText =
      ship.deliveryLimitText != null ? String(ship.deliveryLimitText).trim() : null;
    let deliveryHours = null;
    try {
      const hours =
        ship.deliveryLimitTimeModel?.attrs?.ptsOfferStepModels?.[0]?.selectedPtsOfferTagModel
          ?.agreeDeliveryHours;
      if (hours != null && hours !== '') {
        const n = Number(hours);
        if (Number.isFinite(n)) deliveryHours = n;
      }
    } catch (_) {}
    return { deliveryHours, deliveryText };
  }

  function extractSupplierFlags(ctxData) {
    const root = ctxData?.Root?.fields?.dataJson || {};
    const signs = root.sellerSign?.signs || {};
    let isVerifiedSupplier = !!signs.isSlsj;
    let isFactory = false;
    if (signs.isSuperFactory || signs.isFactory || signs.factory) isFactory = true;
    const sellerFields =
      ctxData?.sellerInfo?.fields ||
      ctxData?.shopInfo?.fields ||
      ctxData?.company?.fields ||
      {};
    if (sellerFields.isFactory || sellerFields.factoryAuth || sellerFields.superFactory) {
      isFactory = true;
    }
    try {
      document.querySelectorAll('[class*="factory"],[class*="超级工厂"],[class*="源头"]').forEach((el) => {
        const t = (el.textContent || '').trim();
        if (/超级工厂|源头工厂|factory/i.test(t)) isFactory = true;
      });
      if (!isVerifiedSupplier) {
        document.querySelectorAll('[class*="slsj"],[class*="实力商家"],[class*="verified"],[class*="supplier"]').forEach((el) => {
          if (/实力商家|实力厂家|verified supplier|top supplier/i.test(el.textContent || '')) isVerifiedSupplier = true;
        });
      }
    } catch (_) {}
    return { isVerifiedSupplier, isFactory };
  }

  function hasHtmlSizeChart(detailHtml) {
    if (!detailHtml || typeof detailHtml !== 'string') return false;
    return /<table[\s\S]*?(bust|waist|hip|length|size|cm|inch)/i.test(detailHtml);
  }

  function isSizeChartShape(w, h) {
    if (!w || !h || w <= 0 || h <= 0) return false;
    return w > h;
  }

  const SIZE_CHART_URL_RE = /尺码|size.?chart|sizechart|规格表/i;

  function detectSizeChartFromUrls(imageUrls) {
    const urls = (imageUrls || []).filter(Boolean).slice(0, 30);
    if (!urls.length) return { sizeChartImageUrl: null, sizeChartCandidates: [] };
    const scored = [];
    for (const url of urls) {
      let score = 0;
      if (SIZE_CHART_URL_RE.test(url)) score = 100;
      else if (/detail|desc/i.test(url)) score = 2;
      if (score > 0) scored.push({ url, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.map((s) => s.url);
    if (!candidates.length) {
      return { sizeChartImageUrl: null, sizeChartCandidates: [] };
    }
    if (candidates.length === 1 || scored[0].score >= 100) {
      return { sizeChartImageUrl: candidates[0], sizeChartCandidates: candidates.slice(0, 5) };
    }
    if (candidates.length >= 2) {
      const top = scored[0].score;
      const second = scored[1].score;
      if (top >= second * 1.35) {
        return { sizeChartImageUrl: candidates[0], sizeChartCandidates: candidates.slice(0, 5) };
      }
    }
    return { sizeChartImageUrl: null, sizeChartCandidates: candidates.slice(0, 5) };
  }

  function needsDimensionRefine(fastResult) {
    if (!fastResult?.sizeChartCandidates?.length) return true;
    if (fastResult.sizeChartImageUrl) return false;
    return fastResult.sizeChartCandidates.length >= 2;
  }

  function getImageDimensions(url, timeoutMs = 1200) {
    return new Promise((resolve) => {
      const img = new Image();
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      img.onload = () => finish({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => finish(null);
      img.src = url;
    });
  }

  async function detectSizeChartFromImages(imageUrls) {
    const urls = (imageUrls || []).filter(Boolean).slice(0, 15);
    if (!urls.length) return { sizeChartImageUrl: null, sizeChartCandidates: [] };
    const scored = [];
    const dimUrls = [];
    for (const url of urls) {
      if (SIZE_CHART_URL_RE.test(url)) {
        scored.push({ url, score: 100 });
      } else {
        dimUrls.push(url);
      }
    }
    const dimHits = await Promise.all(
      dimUrls.slice(0, 5).map(async (url) => {
        const dims = await getImageDimensions(url);
        if (dims && isSizeChartShape(dims.w, dims.h)) {
          return { url, score: dims.w / dims.h };
        }
        return null;
      })
    );
    dimHits.filter(Boolean).forEach((hit) => scored.push(hit));
    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.map((s) => s.url);
    if (candidates.length === 1) {
      return { sizeChartImageUrl: candidates[0], sizeChartCandidates: candidates };
    }
    if (candidates.length >= 2) {
      const top = scored[0].score;
      const second = scored[1].score;
      if (top >= 50 || top >= second * 1.35) {
        return { sizeChartImageUrl: candidates[0], sizeChartCandidates: candidates.slice(0, 5) };
      }
    }
    return {
      sizeChartImageUrl: null,
      sizeChartCandidates: candidates.slice(0, 5)
    };
  }

  function isClothingProduct(title) {
    const classify = global.ExtensionClassify;
    if (!classify?.isClothingTags) return false;
    const tags = classify.classifyProduct?.(title || '')?.tags || [];
    return classify.isClothingTags(tags);
  }

  function applyFastSizeChart(productData, descriptionImages, productTitle, detailHtml) {
    if (!isClothingProduct(productTitle)) {
      productData.sizeChartImageUrl = null;
      productData.sizeChartCandidates = [];
      productData.sizeChartHtmlDetected = false;
      return { needsRefine: false };
    }
    if (detailHtml && hasHtmlSizeChart(detailHtml)) {
      productData.sizeChartImageUrl = null;
      productData.sizeChartCandidates = [];
      productData.sizeChartHtmlDetected = true;
      return { needsRefine: false };
    }
    productData.sizeChartHtmlDetected = false;
    const fast = detectSizeChartFromUrls(descriptionImages);
    productData.sizeChartImageUrl = fast.sizeChartImageUrl;
    productData.sizeChartCandidates = fast.sizeChartCandidates || [];
    return { needsRefine: needsDimensionRefine(fast), fast };
  }

  function dispatchSizeChartRefined(productData) {
    try {
      window.dispatchEvent(
        new CustomEvent('brandr:sizechart-refined', { detail: { productData } })
      );
    } catch (_) {}
  }

  function scheduleSizeChartDimensionRefine(productData, descriptionImages) {
    if (!isClothingProduct(productData.title) || productData.sizeChartHtmlDetected) return;
    void detectSizeChartFromImages(descriptionImages).then((refined) => {
      if (!refined?.sizeChartCandidates?.length && !refined?.sizeChartImageUrl) return;
      if (refined.sizeChartImageUrl) productData.sizeChartImageUrl = refined.sizeChartImageUrl;
      if (refined.sizeChartCandidates?.length) {
        productData.sizeChartCandidates = refined.sizeChartCandidates;
      }
      dispatchSizeChartRefined(productData);
    });
  }

  async function detectSizeChart(detailHtml, descriptionImages, productTitle) {
    if (!isClothingProduct(productTitle)) {
      return {
        sizeChartImageUrl: null,
        sizeChartCandidates: [],
        sizeChartHtmlDetected: false
      };
    }
    if (hasHtmlSizeChart(detailHtml)) {
      return {
        sizeChartImageUrl: null,
        sizeChartCandidates: [],
        sizeChartHtmlDetected: true
      };
    }
    const fast = detectSizeChartFromUrls(descriptionImages);
    if (!needsDimensionRefine(fast)) {
      return { ...fast, sizeChartHtmlDetected: false };
    }
    const fromImages = await detectSizeChartFromImages(descriptionImages);
    return { ...fromImages, sizeChartHtmlDetected: false };
  }

  function extractImagesFromHtml(html, addFn, rules) {
    if (!html || typeof html !== 'string') return;
    const decoded = html
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/');
    const re = /(?:https?:)?\/\/[^"'\s>]*(?:alicdn|1688img)\.com\/[^"'\s>]+/gi;
    let m;
    while ((m = re.exec(decoded)) !== null) {
      let raw = m[0].replace(/[.,;)]+$/, '');
      if (raw.startsWith('//')) raw = `https:${raw}`;
      if (!/\.(jpg|jpeg|png|webp)(\?|$)/i.test(raw) && !/\/img\//i.test(raw)) continue;
      if (!isUrlBlocked(raw, rules)) addFn(raw, { desc: true });
    }
    const attrRe = /(?:data-(?:src|original|lazy-src|lazyload-src|ks-lazyload|lazy|lazyload)|src(?:set)?)\s*=\s*(["'])([\s\S]*?)\1/gi;
    while ((m = attrRe.exec(decoded)) !== null) {
      const values = /srcset/i.test(m[0]) ? urlsFromSrcset(m[2]) : [m[2]];
      values.forEach((raw) => {
        let url = String(raw || '').trim();
        if (url.startsWith('//')) url = `https:${url}`;
        if (!is1688CdnUrl(url) || isUrlBlocked(url, rules)) return;
        addFn(url, { desc: true });
      });
    }
  }

  function extractDescriptionImagesFromWalked(walked, addDescFn, rules) {
    if (walked.descriptionHtml) extractImagesFromHtml(walked.descriptionHtml, addDescFn, rules);
    const lists = [walked.descImages, walked.detailImageList, walked.detailImages, walked.imageList];
    lists.forEach((list) => {
      if (!Array.isArray(list)) return;
      list.forEach((item) => {
        if (typeof item === 'string') addDescFn(item, { desc: true });
        else if (item?.url) addDescFn(item.url, { desc: true });
        else if (item?.fullPathImageURI) addDescFn(item.fullPathImageURI, { desc: true });
      });
    });
  }

  function collectShadowDescriptionImages(addDescFn, rules) {
    const containerSelectors = ['#description', '[id*="description"]', '[class*="detail-desc"]', 'v-detail-c'];
    const visitRoot = (root) => {
      if (!root) return;
      try {
        root.querySelectorAll('img').forEach((img) => {
          imageUrlsFromElement(img).forEach((src) => {
            if (src && !isUrlBlocked(src, rules)) addDescFn(src, { desc: true, el: img });
          });
        });
        root.querySelectorAll('*').forEach((el) => {
          if (el.shadowRoot) visitRoot(el.shadowRoot);
        });
      } catch (_) {}
    };
    containerSelectors.forEach((sel) => {
      try {
        document.querySelectorAll(sel).forEach(visitRoot);
      } catch (_) {}
    });
  }

  const DETAIL_ROOT_SELECTORS = [
    '#description',
    '.module-od',
    '[class*="offer-detail"]',
    '.od-pc-offer',
    '[id*="offer-detail"]'
  ];

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const style = global.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (_) {
      return false;
    }
  }

  function isSafeDescriptionTab(el) {
    if (!el || !isElementVisible(el)) return false;
    if (el.closest('#si-panel, #si-trigger, #si-pick-banner')) return false;
    const tag = el.tagName;
    if (tag === 'A') return false;
    return (
      tag === 'BUTTON' ||
      el.getAttribute('role') === 'tab' ||
      el.hasAttribute('data-tab-key')
    );
  }

  function getDetailRoots() {
    const roots = [];
    DETAIL_ROOT_SELECTORS.forEach((sel) => {
      try {
        document.querySelectorAll(sel).forEach((el) => roots.push(el));
      } catch (_) {}
    });
    return roots.length ? roots : [];
  }

  async function clickDescriptionTab(rules, timeoutMs) {
    const descTimeout = timeoutMs != null ? timeoutMs : DESC_DOM_TIMEOUT_MS;
    const selectors = (rules.descriptionTabSelectors || DEFAULT_RULES.descriptionTabSelectors).filter(
      (sel) => !sel.includes(':contains') && !/a\[href/i.test(sel)
    );
    const roots = getDetailRoots();
    if (!roots.length) return false;

    for (const root of roots) {
      for (const sel of selectors) {
        try {
          const el = root.querySelector(sel);
          if (el && isSafeDescriptionTab(el)) {
            el.click();
            await waitForElement(document, '#desc-lazyload-container img', descTimeout);
            return true;
          }
        } catch (_) {}
      }
      const tabs = root.querySelectorAll('[role="tab"], button[class*="tab"], .tab-item, [data-tab-key]');
      for (const tab of tabs) {
        const text = (tab.textContent || '').trim();
        if (/详情|商品详情|产品详情|description|details|product details/i.test(text) && text.length < 24 && isSafeDescriptionTab(tab)) {
          tab.click();
          await waitForElement(document, '#desc-lazyload-container img', descTimeout);
          return true;
        }
      }
    }
    return false;
  }

  function scanDescriptionImagesDom(rules, addDescFn) {
    const selectors = rules.descriptionImageSelectors || DEFAULT_RULES.descriptionImageSelectors;
    selectors.forEach((sel) => {
      try {
        if (sel.includes(':contains')) return;
        document.querySelectorAll(sel).forEach((img) => {
          imageUrlsFromElement(img).forEach((src) => {
            if (src) addDescFn(src, { desc: true, el: img });
          });
        });
      } catch (_) {}
    });
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const DESC_SCROLL_SELECTORS = [
    '#desc-lazyload-container',
    '[class*="detail-desc"]',
    '.detail-content',
    'v-detail-c',
    '#description'
  ];

  function findDescriptionScrollContainer() {
    for (const sel of DESC_SCROLL_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  /**
   * Scroll through the description block so lazy-loaded detail images far down enter the DOM.
   * Caps wall time so enrichment does not hang the dock.
   */
  async function scrollDescriptionForLazyImages(addDescFn, rules, maxMs) {
    const limit = maxMs != null ? maxMs : DESC_SCROLL_MAX_MS;
    const start = Date.now();
    const container = findDescriptionScrollContainer();
    if (!container) return;

    const originalY = window.scrollY;
    try {
      container.scrollIntoView({ block: 'start', behavior: 'auto' });
      await delay(120);
      scanDescriptionImagesDom(rules, addDescFn);
      collectShadowDescriptionImages(addDescFn, rules);

      let stagnant = 0;
      let lastImgCount = container.querySelectorAll('img').length;
      while (Date.now() - start < limit) {
        const rect = container.getBoundingClientRect();
        if (rect.bottom < window.innerHeight * 0.35) break;

        window.scrollBy(0, Math.max(280, Math.floor(window.innerHeight * 0.75)));
        await delay(180);
        scanDescriptionImagesDom(rules, addDescFn);
        collectShadowDescriptionImages(addDescFn, rules);

        const imgCount = container.querySelectorAll('img').length;
        if (imgCount <= lastImgCount) {
          stagnant += 1;
          if (stagnant >= 3) break;
        } else {
          stagnant = 0;
          lastImgCount = imgCount;
        }
      }
    } catch (_) {
      /* best-effort scroll */
    } finally {
      try {
        window.scrollTo(0, originalY);
      } catch (_) {}
    }
  }

  async function collectDescriptionImagesDom(rules, addDescFn, opts) {
    const descTimeout =
      opts && opts.descDomTimeoutMs != null ? opts.descDomTimeoutMs : DESC_DOM_TIMEOUT_MS;
    const skipTab = opts && opts.skipTabClick;
    const scrollMaxMs =
      opts && opts.descScrollMaxMs != null ? opts.descScrollMaxMs : DESC_SCROLL_MAX_MS;
    if (!skipTab) await clickDescriptionTab(rules, descTimeout);
    collectShadowDescriptionImages(addDescFn, rules);
    scanDescriptionImagesDom(rules, addDescFn);
    if (!document.querySelector('#desc-lazyload-container img')) {
      await waitForElement(document, '#desc-lazyload-container img', descTimeout);
      scanDescriptionImagesDom(rules, addDescFn);
    }
    await scrollDescriptionForLazyImages(addDescFn, rules, scrollMaxMs);
  }

  function lookupVps(label, optionValues, variantPricesStock) {
    if (!variantPricesStock) return {};
    const parts = optionValues && optionValues.length ? optionValues : [label];
    const slash = parts.join(' / ');
    const gt = parts.join('>');
    const candidates = [
      label,
      slash,
      parts.join(';'),
      parts.join('；'),
      gt,
      decodeSkuMapKey(label),
      decodeSkuMapKey(slash),
      decodeSkuMapKey(gt)
    ];
    for (const k of candidates) {
      if (k && variantPricesStock[k]) return variantPricesStock[k];
    }
    return {};
  }

  function collectSkuInfoMaps(ctxData, walked) {
    const maps = [];
    const pushMap = (m) => {
      if (m && typeof m === 'object' && Object.keys(m).length) maps.push(m);
    };
    const root = ctxData?.Root?.fields?.dataJson || {};
    const models = [
      root.skuModel,
      ctxData?.skuModel,
      walked.skuModel
    ].filter(Boolean);
    models.forEach((m) => {
      pushMap(m.skuInfoMap);
      pushMap(m.skuInfoMapOriginal);
    });
    pushMap(walked.skuInfoMap);
    return maps;
  }

  function resolveComboPrice(row, extra, bySku, displayPrice) {
    if (extra.price != null) return extra.price;
    if (row?.price != null) return String(row.price);
    if (bySku?.price != null) return bySku.price;
    return displayPrice || null;
  }

  function resolveComboInventory(row, extra, bySku) {
    if (extra.inventory != null) return extra.inventory;
    if (row?.canBookCount != null) return Number(row.canBookCount);
    if (bySku?.canBookCount != null) return bySku.canBookCount;
    return null;
  }

  function normalizeComboParts(rawParts, skuProps) {
    const V = vn();
    const propNames = (skuProps || []).map((p) => String(p.prop || p.skuPropertyName || '').trim());
    const decoded = rawParts.map((p) => decodeSkuMapKey(p != null ? String(p).trim() : '')).filter(Boolean);
    if (!V || !V.normalizeOptionValue) {
      return decoded.filter((p) => !isInvalidVariantLabel(p));
    }
    const out = [];
    for (let i = 0; i < decoded.length; i++) {
      const propName = propNames[i] || (i === 0 ? 'color' : 'size');
      const raw = decoded[i];
      const norm = V.normalizeOptionValue(propName, raw);
      out.push(norm || raw);
    }
    return out;
  }

  function normalizePackWeightToGrams(value) {
    if (value == null || value === '') return null;
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    if (!Number.isFinite(n) || !(n > 0)) return null;
    if (n <= 50) return Math.round(n * 1000);
    return Math.round(n);
  }

  function getProductPackFields(ctxData, walked) {
    const fields =
      ctxData?.productPackInfo?.fields ||
      walked?.productPackInfo?.fields ||
      ctxData?.Root?.fields?.dataJson?.productPackInfo ||
      {};
    const weightGrams = normalizePackWeightToGrams(fields.unitWeight ?? walked?.unitWeight);
    const positiveDim = (v) => {
      if (v == null || v === '') return null;
      const n = typeof v === 'number' ? v : parseFloat(String(v));
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    return {
      weightGrams,
      length: positiveDim(fields.unitLength),
      width: positiveDim(fields.unitWidth),
      height: positiveDim(fields.unitHeight)
    };
  }

  function extractPackInfoFromDom() {
    const result = { weightGrams: null, length: null, width: null, height: null, rows: [] };
    try {
      const tables = document.querySelectorAll(
        '.module-od-product-pack-info table, .offer-pack-info-list table, [data-module="od_product_pack_info"] table'
      );
      for (const table of tables) {
        const headerCells = table.querySelectorAll('thead th, thead td');
        const headers = [...headerCells].map((th) => (th.textContent || '').trim());
        if (!headers.length) continue;
        const weightColIdx = headers.findIndex((h) => /重量|weight/i.test(h));
        if (weightColIdx < 0) continue;

        const labelColIdxs = [];
        headers.forEach((h, i) => {
          if (i === weightColIdx) return;
          if (/尺码|尺寸|规格|size|sku|颜色|color|款式|型号/i.test(h)) labelColIdxs.push(i);
        });
        if (!labelColIdxs.length) {
          for (let i = 0; i < headers.length; i++) {
            if (i === weightColIdx) continue;
            if (/长|宽|高|length|width|height|体积|volume|数量|qty|件/i.test(headers[i])) continue;
            labelColIdxs.push(i);
            break;
          }
        }

        const lengthColIdx = headers.findIndex((h) => /长度|length/i.test(h) && !/weight/i.test(h));
        const widthColIdx = headers.findIndex((h) => /宽度|width/i.test(h));
        const heightColIdx = headers.findIndex((h) => /高度|height/i.test(h));

        const weights = [];
        const rows = [];
        table.querySelectorAll('tbody tr').forEach((row) => {
          const cells = row.querySelectorAll('td');
          const cell = cells[weightColIdx];
          if (!cell) return;
          const n = parseFloat(String(cell.textContent || '').replace(/[^\d.]/g, ''));
          if (!Number.isFinite(n) || !(n > 0)) return;
          weights.push(n);
          const labelParts = labelColIdxs
            .map((i) => String(cells[i]?.textContent || '').trim())
            .filter(Boolean);
          const positiveDim = (idx) => {
            if (idx < 0 || !cells[idx]) return null;
            const d = parseFloat(String(cells[idx].textContent || '').replace(/[^\d.]/g, ''));
            return Number.isFinite(d) && d > 0 ? d : null;
          };
          rows.push({
            labelParts,
            weightGrams: n,
            length: positiveDim(lengthColIdx),
            width: positiveDim(widthColIdx),
            height: positiveDim(heightColIdx)
          });
        });
        if (weights.length) {
          result.rows = rows;
          result.weightGrams = Math.round(weights.reduce((a, b) => a + b, 0) / weights.length);
          break;
        }
      }
    } catch (_) {}
    return result;
  }

  function normalizeMatchToken(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '');
  }

  function comboOptionTokens(combo) {
    const vals =
      Array.isArray(combo?.optionValues) && combo.optionValues.length
        ? combo.optionValues
        : String(combo?.label || '')
            .split(/\s*\/\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    return vals.map(normalizeMatchToken).filter(Boolean);
  }

  function rowLabelTokens(row) {
    const parts = Array.isArray(row?.labelParts)
      ? row.labelParts
      : [row?.sku1, row?.sku2, row?.sku3].filter((p) => p != null && String(p).trim() !== '');
    return parts.map(normalizeMatchToken).filter(Boolean);
  }

  function scoreLabeledWeightMatch(combo, row) {
    const cTokens = comboOptionTokens(combo);
    const rTokens = rowLabelTokens(row);
    if (!cTokens.length || !rTokens.length) return 0;
    const matched = rTokens.filter((t) => cTokens.includes(t)).length;
    if (matched === 0) return 0;
    let score = matched;
    if (matched === rTokens.length) score += 10;
    if (rTokens.length === 1 && matched === 1) score += 5;
    if (matched === rTokens.length && matched === cTokens.length) score += 5;
    return score;
  }

  function applyLabeledWeightRowsToCombos(combos, rows) {
    if (!Array.isArray(combos) || !Array.isArray(rows) || !rows.length) return combos;
    const usable = rows.filter((row) => {
      const w = row?.weightGrams != null ? Number(row.weightGrams) : Number(row?.weight);
      return Number.isFinite(w) && w > 0 && rowLabelTokens(row).length > 0;
    });
    if (!usable.length) return combos;
    combos.forEach((combo) => {
      if (combo.weight != null) return;
      let best = null;
      let bestScore = 0;
      usable.forEach((row) => {
        const score = scoreLabeledWeightMatch(combo, row);
        if (score > bestScore) {
          bestScore = score;
          best = row;
        }
      });
      if (!best) return;
      const weight = best.weightGrams != null ? Number(best.weightGrams) : Number(best.weight);
      if (Number.isFinite(weight) && weight > 0) combo.weight = weight;
      if (combo.volume == null && best.volume != null) combo.volume = best.volume;
      if (combo.length == null && best.length != null) combo.length = best.length;
      if (combo.width == null && best.width != null) combo.width = best.width;
      if (combo.height == null && best.height != null) combo.height = best.height;
    });
    return combos;
  }

  function applyPackTableRowsToCombos(combos, rows) {
    return applyLabeledWeightRowsToCombos(combos, rows);
  }

  function enrichCombosFromPieceWeightLabels(combos, pieceList) {
    if (!Array.isArray(combos) || !Array.isArray(pieceList) || !pieceList.length) return combos;
    const rows = pieceList
      .map((row) => ({
        labelParts: [row?.sku1, row?.sku2, row?.sku3].filter((p) => p != null && String(p).trim() !== ''),
        weight: row?.weight,
        volume: row?.volume,
        length: row?.length,
        width: row?.width,
        height: row?.height
      }))
      .filter((row) => row.labelParts.length && row.weight != null && Number(row.weight) > 0);
    return applyLabeledWeightRowsToCombos(combos, rows);
  }

  function applyPackWeightToCombos(combos, weightGrams, packFields) {
    if (!Array.isArray(combos) || weightGrams == null || !(weightGrams > 0)) return combos;
    combos.forEach((combo) => {
      if (combo.weight == null) combo.weight = weightGrams;
      if (packFields?.length != null && combo.length == null) combo.length = packFields.length;
      if (packFields?.width != null && combo.width == null) combo.width = packFields.width;
      if (packFields?.height != null && combo.height == null) combo.height = packFields.height;
    });
    return combos;
  }

  function getPieceWeightList(ctxData, walked) {
    const fields = ctxData?.productPackInfo?.fields || {};
    const packScale = fields.pieceWeightScale || {};
    const rootPack =
      ctxData?.Root?.fields?.dataJson?.productPackInfo?.pieceWeightScale ||
      walked?.pieceWeightScale ||
      {};
    const candidates = [
      packScale.pieceWeightScaleInfo,
      fields.pieceWeightScaleInfo,
      rootPack.pieceWeightScaleInfo,
      walked?.pieceWeightScaleInfo,
      Array.isArray(packScale) ? packScale : null,
      Array.isArray(rootPack) ? rootPack : null
    ];
    for (const list of candidates) {
      if (Array.isArray(list) && list.length > 0) return list;
    }
    return [];
  }

  function buildWeightIndexBySkuId(pieceList) {
    const index = {};
    (pieceList || []).forEach((row) => {
      if (row?.skuId == null) return;
      const sid = String(row.skuId);
      index[sid] = {
        weight: row.weight != null ? row.weight : undefined,
        volume: row.volume != null ? row.volume : undefined,
        length: row.length != null ? row.length : undefined,
        width: row.width != null ? row.width : undefined,
        height: row.height != null ? row.height : undefined,
        sku1: row.sku1,
        sku2: row.sku2,
        sku3: row.sku3
      };
    });
    return index;
  }

  function enrichCombosFromWeightIndex(combos, weightIndex, skuProps) {
    if (!weightIndex || !combos) return combos;
    const seen = new Set(combos.map((c) => String(c.skuId || c.skuCode || '')));
    combos.forEach((combo) => {
      const sid = combo.skuId != null ? String(combo.skuId) : combo.skuCode != null ? String(combo.skuCode) : null;
      if (!sid) return;
      const info = weightIndex[sid];
      if (!info) return;
      if (combo.weight == null && info.weight != null) combo.weight = info.weight;
      if (combo.volume == null && info.volume != null) combo.volume = info.volume;
      if (combo.length == null && info.length != null) combo.length = info.length;
      if (combo.width == null && info.width != null) combo.width = info.width;
      if (combo.height == null && info.height != null) combo.height = info.height;
    });
    const labelRows = Object.keys(weightIndex).map((sid) => {
      const info = weightIndex[sid];
      return {
        labelParts: [info.sku1, info.sku2, info.sku3].filter((p) => p != null && String(p).trim() !== ''),
        weight: info.weight,
        volume: info.volume,
        length: info.length,
        width: info.width,
        height: info.height
      };
    });
    applyLabeledWeightRowsToCombos(combos, labelRows);
    Object.keys(weightIndex).forEach((sid) => {
      if (seen.has(sid)) return;
      const info = weightIndex[sid];
      const parts = normalizeComboParts([info.sku1, info.sku2, info.sku3], skuProps);
      if (!parts.length) return;
      combos.push({
        label: parts.join(' / '),
        optionValues: parts,
        skuId: sid,
        skuCode: sid,
        price: null,
        inventory: null,
        weight: info.weight,
        volume: info.volume,
        length: info.length,
        width: info.width,
        height: info.height
      });
      seen.add(sid);
    });
    return combos;
  }

  function buildVariantCombinationsFromContext(ctxData, walked, variantPricesStock, opts) {
    const options = opts || {};
    const skuProps = options.skuProps || [];
    const skuIdIndex = options.skuIdIndex || buildSkuIdIndex(ctxData, walked);
    const displayPrice = options.displayPrice != null ? options.displayPrice : getDisplayPrice(ctxData);
    const skuWeightMap = options.skuWeightMap || getSkuWeightMap(ctxData);
    const V = vn();
    const combos = [];
    const seen = new Set();

    const pieceList = getPieceWeightList(ctxData, walked);
    const weightIndex = buildWeightIndexBySkuId(pieceList);

    (Array.isArray(pieceList) ? pieceList : []).forEach((row) => {
      if (row.skuId == null) return;
      const sid = String(row.skuId);
      if (seen.has(sid)) return;
      seen.add(sid);
      const parts = normalizeComboParts([row.sku1, row.sku2, row.sku3], skuProps);
      if (!parts.length) return;
      const label = parts.join(' / ');
      const extra =
        lookupVps(label, parts, variantPricesStock) ||
        (V && V.lookupNormalizedSku ? V.lookupNormalizedSku(variantPricesStock, parts) : {});
      const bySku = skuIdIndex[sid];
      let weight = row.weight != null ? row.weight : undefined;
      if (weight == null && skuWeightMap[sid] != null) weight = skuWeightMap[sid];
      combos.push({
        label,
        optionValues: parts,
        skuId: sid,
        skuCode: sid,
        price: resolveComboPrice(row, extra, bySku, displayPrice),
        inventory: resolveComboInventory(row, extra, bySku),
        weight,
        volume: row.volume != null ? row.volume : undefined,
        length: row.length != null ? row.length : undefined,
        width: row.width != null ? row.width : undefined,
        height: row.height != null ? row.height : undefined
      });
    });

    if (combos.length === 0) {
      collectSkuInfoMaps(ctxData, walked).forEach((skuInfoMap) => {
        Object.keys(skuInfoMap).forEach((mapLabel) => {
          if (mapLabel === '$ref') return;
          const info = skuInfoMap[mapLabel];
          if (!info || info.skuId == null) return;
          const sid = String(info.skuId);
          if (seen.has(sid)) return;
          seen.add(sid);
          const labelText = decodeSkuMapKey(info.specAttrs || mapLabel);
          const rawPieces = String(labelText)
            .split(/[；;>／/]/)
            .map((s) => s.trim())
            .filter(Boolean);
          const pieces = normalizeComboParts(rawPieces, skuProps);
          if (!pieces.length) return;
          const label = pieces.join(' / ');
          const extra =
            lookupVps(label, pieces, variantPricesStock) ||
            (V && V.lookupNormalizedSku ? V.lookupNormalizedSku(variantPricesStock, pieces) : {});
          combos.push({
            label,
            optionValues: pieces,
            skuId: sid,
            skuCode: sid,
            price: resolveComboPrice(null, extra, { price: info.price != null ? String(info.price) : null }, displayPrice),
            inventory: resolveComboInventory(null, extra, { canBookCount: info.canBookCount }),
            weight: skuWeightMap[sid] != null ? skuWeightMap[sid] : undefined
          });
        });
      });
    }

    if (combos.length === 0 && variantPricesStock) {
      Object.keys(variantPricesStock).forEach((mapLabel) => {
        if (mapLabel === '$ref') return;
        const extra = variantPricesStock[mapLabel];
        if (!extra?.skuCode) return;
        const sid = String(extra.skuCode);
        if (seen.has(sid)) return;
        seen.add(sid);
        const rawPieces = decodeSkuMapKey(mapLabel)
          .split(/[；;>／/]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const pieces = normalizeComboParts(rawPieces, skuProps);
        if (!pieces.length) return;
        const bySku = skuIdIndex[sid];
        combos.push({
          label: pieces.join(' / '),
          optionValues: pieces,
          skuId: sid,
          skuCode: sid,
          price: extra.price || bySku?.price || displayPrice || null,
          inventory: extra.inventory != null ? extra.inventory : (bySku?.canBookCount ?? null),
          weight: skuWeightMap[sid] != null ? skuWeightMap[sid] : undefined
        });
      });
    }

    return combos;
  }

  const CJK_RE = /[\u3400-\u9fff]/;

  function preferVisibleText(raw, visible) {
    const r = String(raw || '').trim();
    const v = String(visible || '').trim().slice(0, 250);
    if (v && (!r || (CJK_RE.test(r) && !CJK_RE.test(v)))) return v;
    return r || v;
  }

  function visibleTitleText(rules) {
    for (const selector of rules?.titleSelectors || DEFAULT_RULES.titleSelectors) {
      const el = document.querySelector(selector);
      const text = (el?.innerText || el?.textContent || '').trim();
      if (text) return text.slice(0, 250);
    }
    return '';
  }

  function visibleLabels(selector) {
    return Array.from(document.querySelectorAll(selector))
      .map((el) => (el.innerText || el.textContent || '').trim())
      .filter((text) => text && text.length < 40);
  }

  function overlayVisibleOptionLabels(productData, rules) {
    const colorSel = rules.colorSelector || DEFAULT_RULES.colorSelector;
    const sizeSel = rules.sizeSelector || DEFAULT_RULES.sizeSelector;
    const maps = [];
    for (const opt of productData.shopifyOptions || []) {
      const isSize = /size|尺码|尺寸/i.test(opt.name || '');
      const isColor = /color|colour|颜色/i.test(opt.name || '');
      const map = new Map();
      if (isSize || isColor) {
        const labels = visibleLabels(isSize ? sizeSel : colorSel);
        const values = opt.values || [];
        const rawCjk = values.some((v) => CJK_RE.test(v.value || v.name || ''));
        const domCjk = labels.some((label) => CJK_RE.test(label));
        if (labels.length && labels.length === values.length && rawCjk && !domCjk) {
          values.forEach((v, i) => {
            const raw = String(v.raw || v.value || v.name || '').trim();
            v.raw = raw;
            v.display = labels[i];
            v.value = labels[i];
            if (v.name) v.name = labels[i];
            if (raw) map.set(raw, labels[i]);
          });
        }
      }
      maps.push(map);
    }
    for (const combo of productData.variantCombinations || []) {
      const parts = combo.optionValues || [];
      const next = parts.map((part, i) => maps[i]?.get(String(part || '').trim()) || part);
      if (next.some((part, i) => part !== parts[i])) {
        combo.rawValues = parts.slice();
        combo.displayValues = next.slice();
        combo.optionValues = next;
        combo.label = next.filter(Boolean).join(' / ');
      }
    }
  }

  function listingStillCjk(productData) {
    if (CJK_RE.test(productData.title || '')) return true;
    for (const opt of productData.shopifyOptions || []) {
      for (const v of opt.values || []) {
        if (CJK_RE.test(v.value || v.name || '')) return true;
      }
    }
    return false;
  }

  function buildOptionsFromSkuProps(skuProps) {
    if (!skuProps || !skuProps.length) return [];
    const V = vn();
    return skuProps
      .map((prop, index) => {
        const name = String(prop.prop || prop.skuPropertyName || `Option ${index + 1}`).trim();
        let values = (prop.value || [])
          .map((v, vi) => {
            const rawName = decodeSkuMapKey(String(v.name || v.value || '').trim());
            if (isInvalidVariantLabel(rawName)) return null;
            const norm = V && V.normalizeOptionValue ? V.normalizeOptionValue(name, rawName) : rawName;
            if (!norm) return null;
            const imgRaw = v.imageUrl || v.img || v.image || v.picUrl || v.skuPropertyImagePath;
            const imageUrl = imgRaw
              ? normalize1688ImageUrl(imgRaw.startsWith('//') ? `https:${imgRaw}` : imgRaw)
              : null;
            const entry = {
              id: String(v.skuId != null ? v.skuId : `${index}-${vi}-${norm}`),
              value: norm,
              selected: false,
              imageUrl: imageUrl || null
            };
            if (isSuspectVariantName(norm)) entry.suspect = true;
            return entry;
          })
          .filter(Boolean);
        if (V && V.dedupeOptionValues) {
          values = V.dedupeOptionValues(values, name);
        }
        return values.length ? { id: `option-${index}`, name, values } : null;
      })
      .filter(Boolean);
  }

  function domFallbackVariants(rules) {
    const variantGroups = new Map();
    const colorSel = rules.colorSelector || DEFAULT_RULES.colorSelector;
    const sizeSel = rules.sizeSelector || DEFAULT_RULES.sizeSelector;

    document.querySelectorAll(colorSel).forEach((label) => {
      const colorName = label.textContent?.trim();
      if (!colorName || colorName.length > 25 || isInvalidVariantLabel(colorName)) return;
      if (!variantGroups.has('颜色')) {
        variantGroups.set('颜色', { id: 'color-option', name: '颜色', values: [] });
      }
      const g = variantGroups.get('颜色');
      if (!g.values.some((v) => v.value === colorName)) {
        const img = label.closest('.sku-filter-button')?.querySelector('img');
        const entry = {
          id: `color-${colorName.toLowerCase().replace(/\s+/g, '-')}`,
          value: colorName,
          selected: false,
          imageUrl: img?.src ? normalize1688ImageUrl(img.src) : null
        };
        if (isSuspectVariantName(colorName)) entry.suspect = true;
        g.values.push(entry);
      }
    });

    document.querySelectorAll(sizeSel).forEach((label) => {
      const sizeName = label.textContent?.trim();
      if (!sizeName || sizeName.length > 12 || isInvalidVariantLabel(sizeName)) return;
      if (!variantGroups.has('尺码')) {
        variantGroups.set('尺码', { id: 'size-option', name: '尺码', values: [] });
      }
      const g = variantGroups.get('尺码');
      if (!g.values.some((v) => v.value === sizeName)) {
        const entry = {
          id: `size-${sizeName.toLowerCase().replace(/\s+/g, '-')}`,
          value: sizeName,
          selected: false,
          imageUrl: null
        };
        if (isSuspectVariantName(sizeName)) entry.suspect = true;
        g.values.push(entry);
      }
    });

    return Array.from(variantGroups.values());
  }

  function resolve1688OptionGroup(shopifyOptions, groupName, propIndex) {
    if (!shopifyOptions.length) return null;
    let g = shopifyOptions.find((x) => x.name === groupName);
    if (g) return g;
    if (shopifyOptions.length === 1) return shopifyOptions[0];
    if (typeof propIndex === 'number' && propIndex >= 0 && propIndex < shopifyOptions.length) {
      return shopifyOptions[propIndex];
    }
    return null;
  }

  function scanForMaterialKeys(obj, mats, depth, maxDepth, visited) {
    if (!obj || depth > maxDepth || typeof obj !== 'object') return;
    if (visited.has(obj)) return;
    visited.add(obj);
    if (Array.isArray(obj)) {
      obj.slice(0, 40).forEach((item) => scanForMaterialKeys(item, mats, depth + 1, maxDepth, visited));
      return;
    }
    Object.keys(obj).slice(0, 80).forEach((key) => {
      const val = obj[key];
      const keyStr = String(key);
      if (/材质|材料|面料|成分|material|fabric/i.test(keyStr)) {
        if (typeof val === 'string' && val.trim()) {
          mats.add(val.trim().length < 80 ? val.trim() : `${keyStr}: ${val.trim().slice(0, 60)}`);
        } else if (val && typeof val === 'object' && (val.value || val.name)) {
          const n = String(val.name || val.attributeName || keyStr).trim();
          const v = String(val.value || val.attributeValue || val.valueName || '').trim();
          if (v) mats.add(n.includes(v) ? n : `${n}: ${v}`);
        }
      }
      if (val && typeof val === 'object') scanForMaterialKeys(val, mats, depth + 1, maxDepth, visited);
    });
  }

  function extractOfferMetaFromDom() {
    const delivery = [];
    const verified = [];
    try {
      const sel =
        '[class*="guarantee"],[class*="protect"],[class*="service-tag"],[class*="od-pc-offer-trade"],[class*="trade-service"]';
      document.querySelectorAll(sel).forEach((el) => {
        const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (t && t.length >= 2 && t.length < 72 && /发货|保障|包|退|换|赔|运|时效|送达/.test(t)) {
          delivery.push(t);
        }
      });
      document
        .querySelectorAll('[class*="seller"],[class*="shop"],[class*="company"],[class*="auth"],[class*="trust"]')
        .forEach((el) => {
          const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
          if (t && t.length >= 2 && t.length < 48 && /认证|诚信|实力|工厂|源头|品牌|旗舰|verified/i.test(t)) {
            verified.push(t);
          }
        });
    } catch (_) {}
    return {
      guaranteedDelivery: delivery.length ? [...new Set(delivery)].slice(0, 6).join(' · ') : null,
      verifiedSupplier: verified.length ? [...new Set(verified)].slice(0, 4).join(' · ') : null
    };
  }

  function extractOfferMeta(ctxData, variantCombinations, materialAttrs) {
    const cogs = ctxData ? extractCogsFromContext(ctxData) : {};
    const delivery = ctxData ? extractDeliveryFromContext(ctxData) : {};
    const supplier = ctxData ? extractSupplierFlags(ctxData) : {};
    const meta = {
      spuCode: extractSpuCode(ctxData),
      displayPrice: getDisplayPrice(ctxData),
      guaranteedDelivery: null,
      verifiedSupplier: null,
      materials: [],
      materialAttrs: materialAttrs && Object.keys(materialAttrs).length ? { ...materialAttrs } : undefined,
      weightGramsMin: null,
      weightGramsMax: null,
      weightGramsTypical: null,
      unitPriceRMB: cogs.unitPriceRMB,
      domesticShippingRMB: cogs.domesticShippingRMB,
      isFreeShipping: cogs.isFreeShipping,
      deliveryHours: delivery.deliveryHours,
      deliveryText: delivery.deliveryText,
      isVerifiedSupplier: supplier.isVerifiedSupplier,
      isFactory: supplier.isFactory
    };

    if (ctxData) {
      const tradeFields =
        ctxData.offerTradeService?.fields ||
        ctxData.tradeService?.fields ||
        ctxData.offerProtect?.fields ||
        ctxData.protectionAtmosphere?.fields ||
        {};
      const deliveryBits = [];
      const pushDelivery = (t) => {
        const s = String(t || '').trim();
        if (!s || s.length > 80) return;
        if (/发货|送达|保障|退换|包邮|运费|晚发|破损|包赔|退货|换货|48|24|72|限时|承诺/.test(s)) {
          deliveryBits.push(s);
        }
      };
      const serviceItems =
        tradeFields.serviceList ||
        tradeFields.tradeServiceList ||
        tradeFields.items ||
        tradeFields.list ||
        [];
      if (Array.isArray(serviceItems)) {
        serviceItems.forEach((item) => {
          pushDelivery(item.serviceName || item.name || item.title || item.text || item.serviceTitle);
        });
      }
      pushDelivery(tradeFields.guaranteeDesc || tradeFields.deliveryGuaranteeText || tradeFields.title);
      meta.guaranteedDelivery =
        delivery.deliveryText ||
        (deliveryBits.length ? [...new Set(deliveryBits)].join(' · ') : null);

      const sellerFields =
        ctxData.sellerInfo?.fields ||
        ctxData.shopInfo?.fields ||
        ctxData.company?.fields ||
        ctxData.seller?.fields ||
        {};
      const verifiedBits = [];
      const pushVerified = (t) => {
        const s = String(t || '').trim();
        if (!s || s.length > 60) return;
        if (/验|认证|诚信通|实力|工厂|源头|品牌|旗舰|trust|verified|金牌|超级工厂/i.test(s)) {
          verifiedBits.push(s);
        }
      };
      pushVerified(sellerFields.companyName || sellerFields.shopName || sellerFields.sellerLoginId);
      if (sellerFields.isAuth || sellerFields.authCompany || sellerFields.strengthAuth || sellerFields.tpYear) {
        const parts = [];
        if (sellerFields.isAuth) parts.push('认证商家');
        if (sellerFields.authCompany) parts.push('企业认证');
        if (sellerFields.strengthAuth) parts.push('实力商家');
        if (sellerFields.tpYear) parts.push(`诚信通 ${sellerFields.tpYear}年`);
        pushVerified(parts.join(' '));
      }
      meta.verifiedSupplier = verifiedBits.length
        ? [...new Set(verifiedBits)].slice(0, 5).join(' · ')
        : supplier.isVerifiedSupplier
          ? '实力商家'
          : null;

      if (materialAttrs && Object.keys(materialAttrs).length) {
        meta.materials = Object.values(materialAttrs).filter(Boolean).slice(0, 10);
      } else {
        const mats = new Set();
        scanForMaterialKeys(ctxData, mats, 0, 7, new WeakSet());
        meta.materials = [...mats].filter(Boolean).slice(0, 10);
      }
    }

    const weights = (variantCombinations || [])
      .map((c) => (c.weight != null ? Number(c.weight) : null))
      .filter((w) => w != null && !Number.isNaN(w) && w > 0);
    if (weights.length) {
      meta.weightGramsMin = Math.min(...weights);
      meta.weightGramsMax = Math.max(...weights);
      meta.weightGramsTypical = Math.round(weights.reduce((a, b) => a + b, 0) / weights.length);
    } else if (ctxData) {
      const pack = getProductPackFields(ctxData, {});
      if (pack.weightGrams != null) {
        meta.weightGramsMin = pack.weightGrams;
        meta.weightGramsMax = pack.weightGrams;
        meta.weightGramsTypical = pack.weightGrams;
      }
      if (pack.length != null) meta.packageLengthCm = pack.length;
      if (pack.width != null) meta.packageWidthCm = pack.width;
      if (pack.height != null) meta.packageHeightCm = pack.height;
    }

    const domMeta = extractOfferMetaFromDom();
    if (!meta.guaranteedDelivery && domMeta.guaranteedDelivery) {
      meta.guaranteedDelivery = domMeta.guaranteedDelivery;
    }
    if (!meta.verifiedSupplier && domMeta.verifiedSupplier) {
      meta.verifiedSupplier = domMeta.verifiedSupplier;
    }
    if (supplier.isFactory && meta.verifiedSupplier && !/工厂/.test(meta.verifiedSupplier)) {
      meta.verifiedSupplier = `${meta.verifiedSupplier} · 工厂`;
    } else if (supplier.isFactory && !meta.verifiedSupplier) {
      meta.verifiedSupplier = '工厂';
    }

    const lengths = (variantCombinations || [])
      .map((c) => (c.length != null ? Number(c.length) : null))
      .filter((n) => n != null && !Number.isNaN(n) && n > 0);
    const widths = (variantCombinations || [])
      .map((c) => (c.width != null ? Number(c.width) : null))
      .filter((n) => n != null && !Number.isNaN(n) && n > 0);
    const heights = (variantCombinations || [])
      .map((c) => (c.height != null ? Number(c.height) : null))
      .filter((n) => n != null && !Number.isNaN(n) && n > 0);
    if (lengths.length) meta.packageLengthCm = medianPositive(lengths);
    if (widths.length) meta.packageWidthCm = medianPositive(widths);
    if (heights.length) meta.packageHeightCm = medianPositive(heights);

    return meta;
  }

  function medianPositive(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function initExtractSession(productData, userRules, opts) {
    const rules = mergeRules(userRules);
    const minDim = rules.minImageDimension || 120;
    const imageUrls = new Set();
    const descUrls = new Set();

    const addGalleryUrl = (raw, meta) => {
      const normalized = normalize1688ImageUrl(raw);
      if (!normalized || !is1688CdnUrl(normalized)) return;
      if (isUrlBlocked(normalized, rules)) return;
      if (normalized.length < 40) return;
      if (!isFullSized1688Image(normalized, rules, { allowNonIbank: meta && meta.fromSku })) return;
      if (meta && meta.el) {
        const w = meta.el.naturalWidth || meta.el.width;
        const h = meta.el.naturalHeight || meta.el.height;
        if (w && h && (w < minDim || h < minDim)) return;
        if (w && h && w / h > 3) return;
      }
      imageUrls.add(normalized);
    };

    const addDescUrl = (raw, meta) => {
      const normalized = normalize1688ImageUrl(raw);
      if (!normalized || !isDescriptionImage(normalized, rules)) return;
      if (isUrlBlocked(normalized, rules)) return;
      descUrls.add(normalized);
    };

    return {
      rules,
      options: opts || {},
      imageUrls,
      descUrls,
      contextSucceeded: false,
      ctxData: null,
      walked: {},
      vis: new WeakSet(),
      detailUrl: null,
      loginWall: false,
      addGalleryUrl,
      addDescUrl
    };
  }

  async function extract1688Core(productData, userRules, opts) {
    const session = initExtractSession(productData, userRules, opts);
    const { rules, options, imageUrls, descUrls, addGalleryUrl, addDescUrl } = session;

    productData.platform = productData.platform || '1688';
    productData.descriptionImages = productData.descriptionImages || [];
    productData.variantCombinations = productData.variantCombinations || [];
    productData.partial = false;
    productData.partialReason = null;

    if (!options.skipPoll && !get1688ContextSync() && !has1688ContextReady()) {
      await waitFor1688Context(CONTEXT_POLL_MAX_MS);
    }

    session.loginWall = detectLoginWall();
    let ctxData = null;

    try {
      ctxData = get1688ContextSync() || global.window?.context?.result?.data;
      if (!ctxData) {
        ctxData = parseContextFromScripts();
      }
      if (ctxData) {
        session.contextSucceeded = true;
        const root = ctxData.Root?.fields?.dataJson || {};
        const skuModel = root.skuModel || {};
        const galleryFields = ctxData.gallery?.fields || {};
        const pt = ctxData.productTitle?.fields || {};
        const temp = root.tempModel || {};

        const titleFromCtx = (galleryFields.subject || pt.title || temp.offerTitle || root.offerTitle || '').trim();
        const visible = visibleTitleText(rules);
        productData.title = preferVisibleText(titleFromCtx, visible);

        productData.spuCode = extractSpuCode(ctxData);

        [...(galleryFields.offerImgList || []), ...(galleryFields.mainImage || [])].forEach((u) =>
          addGalleryUrl(u, { fromSku: false })
        );

        if (Array.isArray(root.images)) {
          root.images.forEach((img) => {
            const u =
              img.fullPathImageURI ||
              (img.imageURI && String(img.imageURI).indexOf('http') === 0
                ? img.imageURI
                : img.imageURI
                  ? `https://cbu01.alicdn.com/img/${String(img.imageURI).replace(/^\/+/, '')}`
                  : null);
            addGalleryUrl(u, { fromSku: false });
          });
        }

        const skuProps = skuModel.skuProps || [];
        if (skuProps.length > 0) {
          productData.shopifyOptions = buildOptionsFromSkuProps(skuProps);
          (skuProps || []).forEach((prop) => {
            (prop.value || []).forEach((v) => {
              const raw = v.imageUrl || v.img || v.image || v.picUrl;
              if (raw) addGalleryUrl(raw, { fromSku: true });
            });
          });
        }

        const skuInfoMap = skuModel.skuInfoMap || skuModel.skuInfoMapOriginal || {};
        const variantPricesStock = buildVariantPricesStockFromSkuInfoMap(skuInfoMap, skuProps);
        if (Object.keys(variantPricesStock).length > 0) {
          productData.variantPricesStock = variantPricesStock;
        }
      }
    } catch (e) {
      console.warn('1688 context extraction:', e);
    }

    session.ctxData = ctxData;
    const walked = session.walked;
    const vis = session.vis;
    try {
      if (ctxData) deepWalk(ctxData, 0, vis, walked);
    } catch (_) {}
    try {
      for (const g of [global.window?.__INIT_DATA__, global.window?.pageData, global.window?.detailData]) {
        if (g) deepWalk(g, 0, vis, walked);
      }
    } catch (_) {}
    if (!walked.skuModel) Object.assign(walked, scanScriptsForWalked());
    if (!walked.skuModel) Object.assign(walked, getCaptures());
    if (!ctxData) {
      const parsedCtx = parseContextFromScripts() || contextFromCaptures();
      if (parsedCtx) {
        ctxData = parsedCtx;
        session.ctxData = ctxData;
        session.contextSucceeded = true;
        try {
          deepWalk(ctxData, 0, vis, walked);
        } catch (_) {}
      }
    }

    if (!productData.shopifyOptions?.length && walked.skuProps?.length) {
      productData.shopifyOptions = buildOptionsFromSkuProps(walked.skuProps);
    } else if (!productData.shopifyOptions?.length && walked.skuModel?.skuProps?.length) {
      productData.shopifyOptions = buildOptionsFromSkuProps(walked.skuModel.skuProps);
    }

    const skuPropsForNorm =
      ctxData?.Root?.fields?.dataJson?.skuModel?.skuProps ||
      walked.skuProps ||
      walked.skuModel?.skuProps ||
      [];

    if (skuPropsForNorm.length) {
      const mergedVps = {};
      collectSkuInfoMaps(ctxData, walked).forEach((map) => {
        Object.assign(mergedVps, buildVariantPricesStockFromSkuInfoMap(map, skuPropsForNorm));
      });
      if (Object.keys(mergedVps).length > 0) {
        productData.variantPricesStock = mergedVps;
      }
    } else if (!productData.variantPricesStock || !Object.keys(productData.variantPricesStock).length) {
      const map = walked.skuInfoMap || walked.skuModel?.skuInfoMap || walked.skuModel?.skuInfoMapOriginal || {};
      const variantPricesStock = buildVariantPricesStockFromSkuInfoMap(map);
      if (Object.keys(variantPricesStock).length > 0) {
        productData.variantPricesStock = variantPricesStock;
      }
    }

    const displayPrice = getDisplayPrice(ctxData);
    const skuIdIndex = buildSkuIdIndex(ctxData, walked);
    const skuWeightMap = getSkuWeightMap(ctxData);
    productData.variantCombinations = buildVariantCombinationsFromContext(
      ctxData,
      walked,
      productData.variantPricesStock,
      { skuIdIndex, displayPrice, skuWeightMap, skuProps: skuPropsForNorm }
    );

    const pieceListForEnrich = getPieceWeightList(ctxData, walked);
    const weightIndex = buildWeightIndexBySkuId(pieceListForEnrich);
    enrichCombosFromWeightIndex(productData.variantCombinations, weightIndex, skuPropsForNorm);
    enrichCombosFromPieceWeightLabels(productData.variantCombinations, pieceListForEnrich);

    const packFields = getProductPackFields(ctxData, walked);
    const packDom = extractPackInfoFromDom();
    if (packDom.rows && packDom.rows.length) {
      applyPackTableRowsToCombos(productData.variantCombinations, packDom.rows);
    }
    let packWeightGrams = packFields.weightGrams;
    if (packWeightGrams == null) {
      packWeightGrams = packDom.weightGrams;
    }
    applyPackWeightToCombos(productData.variantCombinations, packWeightGrams, packFields);
    productData.unitWeight = ctxData?.productPackInfo?.fields?.unitWeight ?? null;
    const comboWeights = (productData.variantCombinations || [])
      .map((c) => Number(c.weight))
      .filter((w) => w > 0);
    if ((!productData.unitWeight || Number(productData.unitWeight) <= 0) && comboWeights.length) {
      comboWeights.sort((a, b) => a - b);
      const mid = Math.floor(comboWeights.length / 2);
      productData.unitWeight = comboWeights.length % 2
        ? comboWeights[mid]
        : Math.round((comboWeights[mid - 1] + comboWeights[mid]) / 2);
    }

    extractDescriptionImagesFromWalked(walked, addDescUrl, rules);
    session.detailUrl = findDetailUrl(ctxData, walked);
    productData.detailUrl = session.detailUrl || null;
    scanDescriptionImagesDom(rules, addDescUrl);
    collectShadowDescriptionImages(addDescUrl, rules);

    if (!productData.title || productData.title === '1688 Product') {
      const visible = visibleTitleText(rules);
      if (visible) productData.title = visible;
    }
    overlayVisibleOptionLabels(productData, rules);

    const hasSkus = (productData.variantCombinations || []).length > 0;
    const hasEnoughImages = imageUrls.size >= 2;
    if (session.loginWall && !hasSkus) {
      productData.partial = true;
      productData.partialReason = 'login_wall';
    } else if (session.loginWall && hasSkus) {
      productData.partial = true;
      productData.partialReason = 'login_wall_limited';
    } else if (!hasSkus && !session.contextSucceeded && !hasEnoughImages) {
      productData.partial = true;
      productData.partialReason = 'incomplete';
    }

    if (imageUrls.size < 2 || !session.contextSucceeded) {
      if (imageUrls.size < 2) {
        (rules.gallerySelectors || DEFAULT_RULES.gallerySelectors).forEach((selector) => {
          document.querySelectorAll(selector).forEach((img) => {
            imageUrlsFromElement(img).forEach((src) => addGalleryUrl(src, { el: img }));
          });
        });
      }

      if (productData.partial && imageUrls.size < 3) {
        try {
          document.querySelectorAll('script').forEach((script) => {
            const content = script.textContent || '';
            if (!content.includes('alicdn.com') || !content.includes('ibank')) return;
            const urlMatches = content.match(/https:\/\/cbu01\.alicdn\.com\/img\/ibank\/[^"'\s]+\.(jpg|jpeg|png|webp)/gi);
            if (urlMatches) urlMatches.forEach((url) => addGalleryUrl(url, {}));
          });
        } catch (_) {}
      }
    }

    if (!productData.shopifyOptions?.length) {
      productData.shopifyOptions = domFallbackVariants(rules);
    }

    try {
      const skuModel = ctxData?.Root?.fields?.dataJson?.skuModel || walked.skuModel || {};
      const skuProps = skuModel.skuProps || [];
      skuProps.forEach((prop, propIndex) => {
        const groupName = String(prop.prop || prop.skuPropertyName || '').trim();
        const group = resolve1688OptionGroup(productData.shopifyOptions || [], groupName, propIndex);
        if (!group) return;
        (prop.value || []).forEach((val) => {
          const variantName = String(val.name || val.value || '').trim();
          const entry = group.values.find((v) => v.value === variantName || v.raw === variantName || v.name === variantName);
          if (!entry) return;
          const raw = val.imageUrl || val.img || val.image || val.picUrl || val.skuPropertyImagePath;
          if (!entry.imageUrl && raw) {
            entry.imageUrl = raw.startsWith('//') ? `https:${raw}` : raw;
          }
        });
      });
    } catch (_) {}

    productData.images = Array.from(imageUrls).slice(0, 50);
    productData.descriptionImages = Array.from(descUrls).slice(0, MAX_DESC_URLS);

    if (!productData.spuCode) {
      productData.spuCode = extractSpuCode(ctxData);
    }

    const materialAttrs = extractMaterial(scrapeAttributes());
    productData.materialAttrs = materialAttrs;

    const cogsFields = ctxData ? extractCogsFromContext(ctxData) : {};
    productData.unitPriceRMB = cogsFields.unitPriceRMB;
    productData.domesticShippingRMB = cogsFields.domesticShippingRMB;
    productData.isFreeShipping = cogsFields.isFreeShipping;

    const deliveryFields = ctxData ? extractDeliveryFromContext(ctxData) : {};
    productData.deliveryHours = deliveryFields.deliveryHours;
    productData.deliveryText = deliveryFields.deliveryText;

    const supplierFields = ctxData ? extractSupplierFlags(ctxData) : {};
    productData.isVerifiedSupplier = supplierFields.isVerifiedSupplier;
    productData.isFactory = supplierFields.isFactory;

    productData.offerMeta = extractOfferMeta(
      ctxData,
      productData.variantCombinations,
      materialAttrs
    );

    applyFastSizeChart(productData, Array.from(descUrls), productData.title, null);
    productData.needsEnglish = listingStillCjk(productData);

    productData.__1688ExtractSession = session;
    return productData;
  }

  async function enrich1688Network(productData, userRules, opts) {
    const rules = mergeRules(userRules);
    let session = productData.__1688ExtractSession;

    if (session) {
      const { imageUrls, descUrls, addDescUrl, detailUrl } = session;
      const detailUrlToUse = detailUrl || productData.detailUrl;
      if (detailUrlToUse) {
        const html = await fetchDetailUrlHtml(detailUrlToUse);
        if (html) extractImagesFromHtml(html, addDescUrl, rules);
      }
      productData.images = Array.from(imageUrls).slice(0, 50);
      productData.descriptionImages = Array.from(descUrls).slice(0, MAX_DESC_URLS);
      if (detailUrlToUse) productData.detailUrl = detailUrlToUse;
      delete productData.__1688ExtractSession;
      return productData;
    }

    const detailUrl = productData.detailUrl;
    const descSet = new Set(productData.descriptionImages || []);
    const gallerySet = new Set(productData.images || []);

    const addDescUrl = (raw) => {
      const normalized = normalize1688ImageUrl(raw);
      if (!normalized || !isDescriptionImage(normalized, rules)) return;
      if (isUrlBlocked(normalized, rules)) return;
      descSet.add(normalized);
    };

    if (detailUrl) {
      const html = await fetchDetailUrlHtml(detailUrl);
      if (html) extractImagesFromHtml(html, addDescUrl, rules);
    }

    productData.descriptionImages = Array.from(descSet).slice(0, MAX_DESC_URLS);
    const merged = [...gallerySet];
    productData.descriptionImages.forEach((u) => {
      if (!merged.includes(u)) merged.push(u);
    });
    productData.images = merged.slice(0, 50);
    return productData;
  }

  function needsDescriptionRefresh(productData) {
    if (!productData || productData.partialReason === 'login_wall') return false;
    // Official detail HTML is the complete description set — stop retrying once it landed.
    if (productData._detailHtmlComplete) return false;
    // Do not stop at TARGET_DESC_URLS (10): later lazy images still need a retry pass.
    return (productData.descriptionImages || []).length < MAX_DESC_URLS;
  }

  async function enrich1688(productData, userRules, opts) {
    let session = productData.__1688ExtractSession;
    if (!session) {
      session = initExtractSession(productData, userRules, opts);
      session.ctxData = get1688ContextSync();
      session.detailUrl = findDetailUrl(session.ctxData, {}) || productData.detailUrl || null;
      (productData.images || []).forEach((u) => session.addGalleryUrl(u));
      (productData.descriptionImages || []).forEach((u) => session.addDescUrl(u));
      productData.__1688ExtractSession = session;
    }

    const { rules, imageUrls, descUrls, addDescUrl, detailUrl } = session;
    const descDomTimeoutMs =
      opts && opts.descDomTimeoutMs != null ? opts.descDomTimeoutMs : DESC_DOM_TIMEOUT_MS;
    const descScrollMaxMs =
      opts && opts.descScrollMaxMs != null ? opts.descScrollMaxMs : DESC_SCROLL_MAX_MS;

    // Skip tab click only when description images are already in the DOM (tab already open).
    const skipDescTabClick = !!document.querySelector('#desc-lazyload-container img');

    const [fetchedHtml] = await Promise.all([
      detailUrl ? fetchDetailUrlImages(detailUrl, addDescUrl, rules) : Promise.resolve(null),
      collectDescriptionImagesDom(rules, addDescUrl, {
        skipTabClick: skipDescTabClick,
        descDomTimeoutMs,
        descScrollMaxMs
      })
    ]);
    const detailHtml = fetchedHtml;
    if (fetchedHtml && String(fetchedHtml).length > 80) {
      productData._detailHtmlComplete = true;
    }

    productData.images = Array.from(imageUrls).slice(0, 50);
    productData.descriptionImages = Array.from(descUrls).slice(0, MAX_DESC_URLS);

    if (descUrls.size >= MIN_DESC_URLS && productData.partialReason === 'incomplete') {
      productData.partial = false;
      delete productData.partialReason;
    } else if (!productData.partial && descUrls.size < MIN_DESC_URLS && !session.loginWall) {
      productData.partial = true;
      productData.partialReason = 'incomplete';
    }

    const descArray = Array.from(descUrls);
    const { needsRefine } = applyFastSizeChart(
      productData,
      descArray,
      productData.title,
      detailHtml
    );

    delete productData.__1688ExtractSession;

    if (needsRefine) {
      scheduleSizeChartDimensionRefine(productData, descArray);
    }

    return productData;
  }

  async function extract1688(productData, userRules, opts) {
    await extract1688Core(productData, userRules, opts);
    await enrich1688(productData, userRules, opts);
    return productData;
  }

  async function extract1688ForInspector(userRules, opts) {
    const pd = await extract1688(
      {
        title: '',
        images: [],
        shopifyOptions: [],
        platform: '1688',
        variantCombinations: []
      },
      userRules,
      opts
    );
    return {
      title: pd.title || '',
      platform: '1688',
      images: pd.images || [],
      descriptionImages: pd.descriptionImages || [],
      spuCode: pd.spuCode || pd.offerMeta?.spuCode || null,
      offerMeta: pd.offerMeta || {},
      options: (pd.shopifyOptions || []).map((opt, idx) => ({
        id: opt.id || `opt-${idx}`,
        name: opt.name,
        values: (opt.values || []).map((v) => ({
          id: v.id,
          value: v.value,
          imageUrl: v.imageUrl || null
        }))
      })),
      variantCombinations: pd.variantCombinations || [],
      vps: pd.variantPricesStock || {},
      rawSkuMap: pd.variantPricesStock || {},
      partial: !!pd.partial,
      partialMsg:
        pd.partialReason === 'login_wall'
          ? 'Log in to 1688 for full SKU list'
          : pd.partialReason === 'login_wall_limited'
            ? 'Some SKUs found — log in for the full matrix'
            : pd.partial
              ? 'Partial data — wait for page to finish loading, then rescrape'
              : ''
    };
  }

  function buildRulesProfile(preview, pickedRules) {
    const profile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      sourceUrl: location.href,
      gallerySelectors: [...DEFAULT_RULES.gallerySelectors],
      colorSelector: DEFAULT_RULES.colorSelector,
      sizeSelector: DEFAULT_RULES.sizeSelector,
      descriptionTabSelectors: [...DEFAULT_RULES.descriptionTabSelectors],
      descriptionImageSelectors: [...DEFAULT_RULES.descriptionImageSelectors],
      imageUrlBlocklist: [...DEFAULT_RULES.imageUrlBlocklist],
      blockedImageUrls: [],
      blockedImagePatterns: [],
      minImageDimension: DEFAULT_RULES.minImageDimension,
      notes: ''
    };
    if (pickedRules && typeof pickedRules === 'object') {
      Object.assign(profile, pickedRules);
      if (Array.isArray(pickedRules.blockedImageUrls)) {
        profile.blockedImageUrls = [...pickedRules.blockedImageUrls];
      }
      if (Array.isArray(pickedRules.blockedImagePatterns)) {
        profile.blockedImagePatterns = [...pickedRules.blockedImagePatterns];
      }
    }
    if (preview && preview.title) {
      profile.notes = `Validated on ${location.pathname}`;
    }
    return profile;
  }

  function guessSizeChartIndex(images, descriptionImages) {
    const all = [...(images || []), ...(descriptionImages || [])];
    let bestIdx = null;
    let bestScore = -1;
    all.forEach((url, i) => {
      let score = 0;
      if (/尺码|size.?chart|sizechart|规格表/i.test(url)) score += 10;
      if (/detail|desc/i.test(url)) score += 2;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    });
    return bestIdx;
  }

  global.Extract1688 = {
    DEFAULT_RULES,
    mergeRules,
    poll1688,
    waitFor1688Context,
    get1688ContextSync,
    extract1688,
    extract1688Core,
    enrich1688Network,
    enrich1688,
    extract1688ForInspector,
    extractOfferMeta,
    buildRulesProfile,
    buildVariantCombinationsFromContext,
    guessSizeChartIndex,
    normalize1688ImageUrl,
    isFullSized1688Image,
    isDescriptionImage,
    extractImagesFromHtml,
    imageUrlsFromElement,
    urlsFromSrcset,
    isInvalidVariantLabel,
    isUrlBlocked,
    detectLoginWall,
    cleanAttrValue,
    scrapeAttributes,
    extractMaterial,
    decodeSkuMapKey,
    isJunkVariantName: (name) => {
      const V = vn();
      return V ? V.isJunkVariantName(name) : false;
    },
    normalizeColor: (raw) => (vn() ? vn().normalizeColor(raw) : raw),
    normalizeSize: (raw) => (vn() ? vn().normalizeSize(raw) : raw),
    detectSizeChartFromImages,
    detectSizeChartFromUrls,
    isSizeChartShape,
    MIN_DESC_URLS,
    TARGET_DESC_URLS,
    MAX_DESC_URLS,
    needsDescriptionRefresh
  };
})(typeof window !== 'undefined' ? window : global);
