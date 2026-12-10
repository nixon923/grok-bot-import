/**
 * buildLaunchPlan — pure function, no network calls.
 *
 * Produces the exact Meta Graph API payloads for:
 *   - 1 campaign (CBO, OUTCOME_SALES, PAUSED)
 *   - 3 ad sets (one per interest group, PAUSED)
 *   - up to 10 creative templates (one per selected image)
 *   - 3×N ad templates (one per ad-set × image)
 *
 * IDs (campaign_id, adset_id, creative_id, image_hash) are NOT filled in here —
 * the execution layer fills those after the actual API calls.
 */

// Currencies that use 0 decimal places (no cents).
const ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW',
  'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

/** Convert a major-unit amount (e.g. 90.00) to minor units (e.g. 9000 for USD). */
export function toMinorUnits(amount, currency) {
  const major = Number(amount);
  if (!Number.isFinite(major) || major <= 0) throw new Error(`Invalid budget amount: ${amount}`);
  const upper = String(currency || 'USD').toUpperCase();
  if (ZERO_DECIMAL.has(upper)) return Math.round(major);
  return Math.round(major * 100);
}

/** Returns "NOV 27 (THU)" in America/Vancouver local time. */
export function campaignDateSuffix(date = new Date()) {
  const opts = { timeZone: 'America/Vancouver' };
  const month = date.toLocaleString('en-US', { ...opts, month: 'short' }).toUpperCase();
  const day = date.toLocaleString('en-US', { ...opts, day: 'numeric' });
  const weekday = date.toLocaleString('en-US', { ...opts, weekday: 'short' }).toUpperCase();
  return `${month} ${day} (${weekday})`;
}

/** Truncate to ≤max chars at a word boundary. */
export function truncateHeadline(title, max = 40) {
  const s = String(title || '');
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max);
  return cut > 1 ? s.slice(0, cut) : s.slice(0, max);
}

/** Normalise an ad account ID to act_<digits>. */
export function normalizeAdAccountId(value) {
  const s = String(value || '').trim().replace(/\s/g, '');
  if (!s) return '';
  if (/^act_\d+$/.test(s)) return s;
  if (/^\d+$/.test(s)) return `act_${s}`;
  return s; // keep as-is; validation will reject it
}

const UTM_TAGS =
  'utm_source=facebook&utm_medium=paid' +
  '&utm_campaign={{campaign.id}}&utm_id={{campaign.id}}' +
  '&utm_content={{ad.id}}&utm_term={{adset.id}}' +
  '&fb_placement={{placement}}&fb_site={{site_source_name}}';

/**
 * @param {object} input
 *   settings      - { ad_account_id, page_id, pixel_id, instagram_actor_id,
 *                     default_country, default_budget_minor, default_primary_text,
 *                     default_headline, default_description }
 *   product       - { title, url, currency }
 *   images        - string[] of image URLs (1–10)
 *   interestGroups - [{id, name}[]][3]
 *   primaryText   - string (required; falls back to settings.default_primary_text)
 *   headline      - string (optional; defaults to truncated product title)
 *   description   - string (optional)
 *   dailyBudget   - number in major units (e.g. 90.00)
 *   country       - ISO-3166-1 alpha-2 (e.g. "US")
 *   gender        - "all" | "male" | "female"
 *
 * @returns {{ campaign, adSets, images, creativeTemplates, adTemplates, warnings, errors, summary }}
 */
export function buildLaunchPlan(input = {}) {
  const {
    settings = {},
    product = {},
    images = [],
    interestGroups = [],
    primaryText,
    headline,
    description,
    dailyBudget,
    country,
    gender = 'all',
  } = input;

  const errors = [];
  const warnings = [];

  // ── Required settings ────────────────────────────────────────────────────────
  if (!settings.ad_account_id) errors.push('Ad account ID is required.');
  if (!settings.page_id) errors.push('Page ID is required.');
  if (!settings.pixel_id) errors.push('Pixel ID is required.');
  if (!country) errors.push('Country is required.');

  // ── Token presence is checked in routes, not here ──────────────────────────

  // ── Copy ─────────────────────────────────────────────────────────────────────
  const resolvedPrimaryText = String(primaryText || settings.default_primary_text || '').trim();
  if (!resolvedPrimaryText) {
    errors.push(
      'Primary text is required. Add a default in settings or fill in the copy field.',
    );
  }

  // ── Interest groups ──────────────────────────────────────────────────────────
  if (!Array.isArray(interestGroups) || interestGroups.length !== 3) {
    errors.push('Exactly 3 interest groups are required.');
  } else {
    for (let i = 0; i < 3; i++) {
      if (!Array.isArray(interestGroups[i]) || interestGroups[i].length === 0) {
        errors.push(`Interest group ${i + 1} needs at least one interest.`);
      }
    }
  }

  // ── Images ────────────────────────────────────────────────────────────────────
  const cleanImages = (Array.isArray(images) ? images : [])
    .map((u) => String(u || '').trim())
    .filter((u) => u.startsWith('https://'));

  if (cleanImages.length === 0) errors.push('At least one product image is required (must be https://).');
  if (cleanImages.length > 10) {
    warnings.push('More than 10 images selected; only the first 10 will be used.');
    cleanImages.splice(10);
  }

  // ── Product URL ────────────────────────────────────────────────────────────────
  const productUrl = String(product.url || '').trim();
  if (!productUrl.startsWith('https://')) {
    errors.push('Product URL is required and must be https://.');
  }

  if (errors.length) {
    return { campaign: null, adSets: [], creativeTemplates: [], adTemplates: [], images: cleanImages, warnings, errors, summary: null };
  }

  // ── Build campaign ────────────────────────────────────────────────────────────
  const currency = String(product.currency || 'USD').toUpperCase();
  const budget = toMinorUnits(Number(dailyBudget) || 90, currency);
  const productTitle = String(product.title || 'Product');
  const dateSuffix = campaignDateSuffix();
  const campaignName = `${productTitle} // ${dateSuffix} // CBO`;

  const campaign = {
    name: campaignName,
    objective: 'OUTCOME_SALES',
    special_ad_categories: ['NONE'],
    buying_type: 'AUCTION',
    daily_budget: budget,
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    status: 'PAUSED',
  };

  // ── Build 3 ad sets ──────────────────────────────────────────────────────────
  const gendersArray = gender === 'male' ? [1] : gender === 'female' ? [2] : [1, 2];

  const adSets = interestGroups.map((interests, i) => {
    const firstInterestName = (interests[0]?.name || `GROUP ${i + 1}`).toUpperCase();
    const adSetName = `${productTitle} - ${country} // ${firstInterestName}`;
    return {
      name: adSetName,
      optimization_goal: 'OFFSITE_CONVERSIONS',
      billing_event: 'IMPRESSIONS',
      promoted_object: {
        pixel_id: String(settings.pixel_id),
        custom_event_type: 'PURCHASE',
      },
      optimization_goal_metadata: {
        optimization_goal_metric: 'MAXIMIZE_CONVERSIONS',
      },
      targeting: {
        geo_locations: { countries: [country] },
        age_min: 18,
        age_max: 65,
        genders: gendersArray,
        flexible_spec: [{ interests: interests.map(({ id, name }) => ({ id: String(id), name: String(name) })) }],
        // Advantage+ placements: let Meta decide placement across surfaces.
        use_advantage_plus_placements: true,
        // Keep chosen interests strict; advantage_audience = 0 prevents auto-broadening.
        // See Meta API v27.0 targeting_automation for details.
        targeting_automation: { advantage_audience: 0 },
      },
      status: 'PAUSED',
      // Note: no daily_budget here — budget lives on the campaign (CBO).
      // Note: no bid_amount / bid_cap / target_cost — LOWEST_COST_WITHOUT_CAP handles it.
    };
  });

  // ── Build creative templates ──────────────────────────────────────────────────
  // image_hash is set to '__UPLOAD__' as a placeholder; the execution layer replaces it
  // after uploading the image to the ad account via /adimages.
  const resolvedHeadline = String(headline || settings.default_headline || truncateHeadline(productTitle)).trim();
  const resolvedDescription = String(description || settings.default_description || '').trim();

  const pageId = String(settings.page_id);
  const instagramActorId = String(settings.instagram_actor_id || '').trim();

  const creativeTemplates = cleanImages.map((imageUrl, i) => {
    const linkData = {
      message: resolvedPrimaryText,
      name: resolvedHeadline,
      link: productUrl,
      call_to_action: { type: 'SHOP_NOW' },
      image_hash: '__UPLOAD__', // replaced by execution layer after image upload
    };
    if (resolvedDescription) linkData.description = resolvedDescription;

    const oss = { page_id: pageId, link_data: linkData };
    if (instagramActorId) oss.instagram_actor_id = instagramActorId;

    return {
      name: `${productTitle} - creative ${i + 1}`,
      object_story_spec: oss,
      url_tags: UTM_TAGS,
      // Opt out of product showcase/collection ads for this link creative type.
      // If the API accepts creative_features_spec for this creative type (v27), set:
      // creative_features_spec: { creative_features: { product_extensions: { enroll_status: 'OPT_OUT' } } }
      // Otherwise leave it out (the API would return a user error for unsupported creative types).
      _imageUrl: imageUrl,  // used by execution layer for upload; stripped before Meta call
      _imageIndex: i,
    };
  });

  // ── Build ad templates ────────────────────────────────────────────────────────
  // 3 ad sets × N images = 3N ads.
  const adTemplates = [];
  for (let adSetIndex = 0; adSetIndex < 3; adSetIndex++) {
    for (let imageIndex = 0; imageIndex < cleanImages.length; imageIndex++) {
      adTemplates.push({
        name: `VAR${imageIndex + 1}`,
        adSetIndex,
        imageIndex,
        status: 'PAUSED',
      });
    }
  }

  // ── Summary ───────────────────────────────────────────────────────────────────
  const budgetDisplay = (Number(dailyBudget) || 90).toFixed(2);
  const summary = {
    campaignName,
    dailyBudget: `${currency} ${budgetDisplay}/day`,
    dailyBudgetMinor: budget,
    adSetCount: 3,
    adCount: adTemplates.length,
    imageCount: cleanImages.length,
    country,
    gender: gendersArray.length === 2 ? 'all' : gender,
    interestGroups: interestGroups.map((g) =>
      g.map((interest) => interest.name).join(', '),
    ),
    productUrl,
    productUrlWithUtmExample:
      `${productUrl}?${UTM_TAGS.replace(/\{\{[^}]+\}\}/g, '<macro>')}`,
  };

  return {
    campaign,
    adSets,
    images: cleanImages,
    creativeTemplates,
    adTemplates,
    warnings,
    errors: [],
    summary,
  };
}
