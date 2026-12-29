// Store Kit prompts: one per page and one per photo style. Defaults live here;
// the owner's edits are saved in kit_prompts and win. {{placeholders}} are
// filled in code from the brand kit.

const now = () => new Date().toISOString();

export const RULES_ID = 'rules';

const DEFAULT_RULES = `House rules (Google Merchant Center safe):
- The FACTS block is the single source of truth. Reuse each fact sentence word for word. Never invent a number, address, time frame, payment method or practice that is not in FACTS.
- Write in {{spelling}}. Short, plain sentences. Same phrasing for the same fact on every page.
- Honest business model: products are made by manufacturing partners and ship from their facilities, unless FACTS say otherwise. Never claim "we make", "handmade", "designed in", "our warehouse", or local stock.
- Banned words: luxury, quiet luxury, hand-selected, small batch, boutique, curated, built to last, sample tested, no filler, premium quality, waterproof, anti-theft, lifetime warranty, best in the world, guaranteed.
- No urgency, countdowns, stock counts, ratings, reviews, testimonials, press logos or "as seen in".
- No placeholders, no brackets, no other brand names.
- Output clean HTML for the Shopify page editor: <h2>, <h3>, <p>, <ul>, <li>, <strong>, <a>. No inline styles, no <html>/<body>, no markdown.`;

const POLICY_TAIL = `End the page with this block exactly as given:
{{dealing_with}}`;

export const SECTIONS = [
  {
    key: 'about',
    title: 'About us',
    group: 'approval',
    hint: 'Brand story, who runs it, how it works',
    prompt: `Write the About Us page for {{brand}} ({{domain}}), an online store selling {{niche}} to {{audience}} in {{countries}}.
Story notes from the owner: {{story}}
Explain plainly who we are, what we sell, how orders are made and shipped (use the FACTS sentences), and how to reach us. Warm but factual, 250–400 words. No claims about craftsmanship or exclusivity.
${POLICY_TAIL}`,
  },
  {
    key: 'contact',
    title: 'Contact',
    group: 'approval',
    hint: 'Email, phone, hours, addresses',
    prompt: `Write the Contact page for {{brand}}. List email, phone, support hours with timezone, response time, registered address and returns address (labelled returns only) using the FACTS sentences. Add one short line asking customers to include their order number. Under 180 words.
${POLICY_TAIL}`,
  },
  {
    key: 'shipping',
    title: 'Shipping policy',
    group: 'approval',
    hint: 'Processing, delivery, cost, duties',
    prompt: `Write the Shipping Policy for {{brand}}, shipping to {{countries}}.
Sections: Where orders ship from, Processing time, Delivery time, Shipping cost, Duties and taxes, Tracking, Delays and lost parcels, Wrong address.
Every time frame and cost must be the exact FACTS sentence. Do not hedge ("usually", "typically").
${POLICY_TAIL}`,
  },
  {
    key: 'refund',
    title: 'Returns & refunds',
    group: 'approval',
    hint: 'Window, who pays, refund timing',
    prompt: `Write the Returns & Refunds Policy for {{brand}} (customers in {{countries}}).
Sections: Return window, How to start a return (email us with the order number), Condition of items, Return shipping, Damaged, faulty or wrong items, Refunds, Exchanges, Statutory rights.
Use the FACTS sentences exactly. Say returns go to the returns address only.
${POLICY_TAIL}`,
  },
  {
    key: 'privacy',
    title: 'Privacy policy',
    group: 'approval',
    hint: 'Data, cookies, SMS, rights',
    prompt: `Write the Privacy Policy for {{brand}} ({{domain}}), operated by the entity in FACTS, serving {{countries}}.
Cover: who we are, what we collect, how we use it, payment processing (by our payment providers, we never see full card numbers), cookies and analytics, marketing email, SMS (use the FACTS sentence exactly), sharing with service providers, retention, your rights (include GDPR/UK GDPR rights if EU or UK is a market, CCPA if the US is), children, changes, contact.
Start with "Last updated: {{today}}". Describe only practices in FACTS.
${POLICY_TAIL}`,
  },
  {
    key: 'terms',
    title: 'Terms of service',
    group: 'approval',
    hint: 'Orders, pricing, liability, law',
    prompt: `Write the Terms of Service for {{brand}} ({{domain}}), operated by the entity in FACTS.
Cover: overview, eligibility (FACTS age sentence), orders and acceptance, prices and currency, payment (FACTS sentence), shipping and returns (refer to the policies, repeat the FACTS sentences), product information and colours, intellectual property, limitation of liability, governing law (the country where the business is registered, from FACTS), changes, contact.
${POLICY_TAIL}`,
  },
  {
    key: 'payments',
    title: 'Payment methods',
    group: 'approval',
    hint: 'Exactly what checkout shows',
    prompt: `Write a short Payment Methods page for {{brand}}. List exactly the payment methods in FACTS, nothing else. Mention secure checkout handled by our payment providers, the currency sentence, and when the card is charged (at order). Under 150 words.
${POLICY_TAIL}`,
  },
  {
    key: 'faq',
    title: 'FAQ',
    group: 'approval',
    hint: '10–14 questions, same facts',
    prompt: `Write an FAQ page for {{brand}} with 10–14 questions customers in {{countries}} actually ask: where orders ship from, processing and delivery time, shipping cost, duties, tracking, returns, return shipping, refunds, payment methods, sizing, changing an order, contact.
Format: <h3>Question</h3><p>Answer</p>. Answers reuse the FACTS sentences exactly.`,
  },
  {
    key: 'home',
    title: 'Home page',
    group: 'approval',
    hint: 'Hero, intro, value row, newsletter',
    prompt: `Write the home page text for {{brand}}, selling {{niche}} to {{audience}}. Tone: {{tone}}
Return these labelled blocks in HTML:
<h2>Hero</h2> 3 headline options (max 6 words each), 3 subheadline options (max 14 words), 1 button label.
<h2>Intro</h2> one 40–60 word paragraph.
<h2>Value row</h2> 4 items, each a 2–3 word title and one factual line from FACTS (shipping, returns, payments, support).
<h2>Newsletter</h2> title and one line. No discount promises unless stated in FACTS.`,
  },
  {
    key: 'products',
    title: 'Product pages',
    group: 'approval',
    hint: 'Copy for your 5 hero products',
    prompt: `Write product page copy for these {{brand}} products:
{{products}}
For each product: <h2>Product title</h2>, a factual 60–90 word description (what it is, how it's worn or used, fit), a bullet list of details (material exactly as given; if no material is given, write "See label" — never guess), then three accordion blocks: <h3>Shipping</h3>, <h3>Returns</h3>, <h3>Payment</h3>, each one or two FACTS sentences. No superlatives, no performance claims.`,
  },
];

export const CAMPAIGN_SECTION = {
  key: 'campaign',
  title: 'Banner copy',
  group: 'studio',
  hint: 'Headlines for a season or sale',
  prompt: `Write banner copy for {{brand}} ({{niche}}, {{audience}}) for {{season}}. Tone: {{tone}}
Return HTML: <h2>Headlines</h2><ul> 6 options, max 6 words </ul> <h2>Subheadlines</h2><ul> 4 options, max 14 words </ul> <h2>Buttons</h2><ul> 3 options, 2–3 words </ul> <h2>Announcement bar</h2><ul> 3 options, max 10 words, factual (shipping, returns) </ul>.
Only mention a discount if this note gives one: {{note}}`,
};

// Design placeholders only: written so designers can lay out the review
// section before launch. Exports are marked; the Check flags them on pages.
export const REVIEWS_SECTION = {
  key: 'reviews',
  title: 'Sample reviews',
  group: 'studio',
  hint: 'Placeholder reviews for design mockups',
  prompt: `Write {{count}} sample customer reviews for the product page of {{product}} on {{brand}} ({{niche}}, {{audience}}), customers in {{countries}}.
These are design placeholders for our designers' mockups before launch. Make them read like real reviews on a busy store:
- Mixed lengths: some one line, some 3–4 sentences. Natural, specific, a little imperfect. No marketing words.
- Ratings mostly 5, some 4, at most one 3 that mentions a small, honest gripe (fit, colour on screen, wanted another colour).
- Talk about fit and sizing, how it looks on, comfort, the material ({{product_notes}}), compliments, the occasion they wore it to.
- Delivery and returns only as stated in FACTS. No claims about quality, origin or materials beyond FACTS.
- Names: first name and last initial, matching the markets. Location: a real town in one of the markets. Dates within the last 4 months before {{today}}.
- Size bought, if it makes sense for the product.
Return HTML only, one element per review, nothing else:
<article data-rating="5" data-name="Sarah M." data-location="Leeds, UK" data-date="2026-10-14" data-size="M"><h4>Short title</h4><p>Review text.</p></article>
Owner note: {{note}}`,
};

export const SEASONS = [
  ['spring', 'Spring'],
  ['summer', 'Summer'],
  ['autumn', 'Autumn'],
  ['holiday', 'Holiday'],
  ['black-friday', 'Black Friday'],
  ['new-year', 'New Year'],
  ['valentines', "Valentine's"],
  ['mothers-day', "Mother's Day"],
];

const SEASON_LOOK = {
  spring: 'fresh spring morning, blossom trees, soft green and pastel tones',
  summer: 'warm summer afternoon, sunlit, Mediterranean blues and sand tones',
  autumn: 'golden autumn light, falling leaves, rust and camel tones',
  holiday: 'festive holiday season, warm string lights, wreaths, gift boxes with deep red ribbons',
  'black-friday': 'sleek evening city scene, dark moody tones with warm window light',
  'new-year': 'crisp winter evening, soft sparkle lights, champagne and ivory tones',
  valentines: 'romantic soft light, blush and deep red tones, flowers',
  'mothers-day': 'gentle spring daylight, flowers, a relaxed family moment',
};

export function seasonLook(id) {
  return SEASON_LOOK[id] || '';
}

export function seasonName(id) {
  return (SEASONS.find(([key]) => key === id) || [id, id])[1];
}

// Photo styles. ref = preview shown in the desk (public/kit/refs).
const NO_TEXT = 'No text, no logos, no watermarks, no brand names.';
const UGC_LOOK = 'Shot on a recent iPhone, natural light, true colours, slight handheld imperfection, realistic skin texture. Looks like a real customer photo, not an advert.';

export const IMAGE_KINDS = [
  ['hero', 'Hero'],
  ['seasonal', 'Seasonal'],
  ['scenes', 'Scenes'],
  ['collections', 'Collections'],
  ['ugc', 'UGC'],
];

export const IMAGE_PRESETS = [
  {
    id: 'hero-city', person: 'two stylish women, one in her 40s and one in her 60s', kind: 'hero', name: 'City walk', ref: '/kit/refs/hero-city.jpg', aspect: '16:9', product: 'optional',
    prompt: `Wide editorial lifestyle photograph for the homepage hero banner of {{brand}}, a {{niche}} store. {{person}} walking along an upscale shopping street in {{setting}}, smiling naturally, carrying matte black shopping bags with gold ribbon handles. Wearing {{product}}. Warm golden evening light, shallow depth of field, soft bokeh shop windows. Keep calm empty space on one side for headline text. ${NO_TEXT}`,
  },
  {
    id: 'hero-riviera', person: 'a smiling couple in their early 30s', kind: 'hero', name: 'Riviera', ref: '/kit/refs/hero-riviera.jpg', aspect: '16:9', product: 'optional',
    prompt: `Wide sunlit lifestyle photograph for the homepage hero of {{brand}}. {{person}} relaxing on a teak outdoor sofa beside an infinity pool at a modern stone villa overlooking the sea, {{setting}} feel. Wearing {{product}}. Clear blue sky, crisp midday light, relaxed genuine smiles. Leave open space for headline text. ${NO_TEXT}`,
  },
  {
    id: 'hero-rooftop', person: 'a smiling couple in their early 30s', kind: 'hero', name: 'Rooftop', ref: '/kit/refs/hero-rooftop.jpg', aspect: '16:9', product: 'optional',
    prompt: `Wide lifestyle photograph for the homepage hero of {{brand}}. {{person}} sitting on a cream outdoor sofa on a travertine rooftop terrace with a glass railing and a city skyline at dusk, {{setting}}. Wearing {{product}}. Soft pastel sky, warm city lights, candid conversation. Leave open space for headline text. ${NO_TEXT}`,
  },
  {
    id: 'season-street', person: 'two women friends in their 40s and 50s', kind: 'seasonal', name: 'Street', ref: '/kit/refs/banner-holiday.jpg', aspect: '16:9', product: 'optional',
    prompt: `Wide seasonal campaign banner photo for {{brand}}. {{person}} walking and laughing together down a charming street in {{setting}}. Season: {{season_look}}. Wearing {{product}}. Cinematic golden light, natural candid moment, editorial quality. Keep space on one side for sale text. ${NO_TEXT}`,
  },
  {
    id: 'season-gathering', person: 'three women friends in their 40s and 50s', kind: 'seasonal', name: 'Gathering', ref: '/kit/refs/banner-market.jpg', aspect: '4:5', product: 'optional',
    prompt: `Seasonal lifestyle photo for {{brand}}. A small group of friends ({{person}}) laughing together outdoors at a local market in {{setting}}, holding warm drinks. Season: {{season_look}}. Wearing {{product}}. Natural candid joy, soft warm light, rich colour. ${NO_TEXT}`,
  },
  {
    id: 'season-shopping', person: 'two elegant women, one in her 40s and one in her 60s', kind: 'seasonal', name: 'Shopping', ref: '/kit/refs/banner-street.jpg', aspect: '21:9', product: 'optional',
    prompt: `Ultra-wide seasonal sale banner photo for {{brand}}. {{person}} walking past elegant shop windows in {{setting}}, carrying black shopping bags. Season: {{season_look}}. Wearing {{product}}. The left half is a calm stone wall with empty space for sale text. Soft warm light. ${NO_TEXT}`,
  },
  {
    id: 'scene-interior', person: '', kind: 'scenes', name: 'Interior', ref: '/kit/refs/scene-interior.jpg', aspect: '4:5', product: 'optional',
    prompt: `Calm minimal interior photograph for {{brand}} website sections: a light oak dining table, woven pendant lamps, linen textures, dried flowers, soft daylight from tall windows, {{setting}} home. {{product}} placed naturally if given. Neutral warm palette. ${NO_TEXT}`,
  },
  {
    id: 'scene-couple', person: 'a couple in their 30s', kind: 'scenes', name: 'People', ref: '/kit/refs/hero-rooftop.jpg', aspect: '4:5', product: 'optional',
    prompt: `Editorial lifestyle photo for {{brand}} website sections: {{person}} in a relaxed candid moment in {{setting}}. Wearing {{product}}. Natural light, gentle smiles, neutral warm palette, generous space around the subject. ${NO_TEXT}`,
  },
  {
    id: 'scene-texture', person: '', kind: 'scenes', name: 'Texture', ref: '', aspect: '1:1', product: 'optional',
    prompt: `Close-up texture photograph for {{brand}} website backgrounds: soft knit, linen and leather details in warm neutral tones, raking natural light, shallow depth of field. {{product}} detail if given. ${NO_TEXT}`,
  },
  {
    id: 'col-model', person: 'a woman in her 30s', kind: 'collections', name: 'On model', ref: '/kit/refs/ugc-outdoor.jpg', aspect: '4:5', product: 'required',
    prompt: `Collection thumbnail photo for {{brand}}: {{person}} wearing {{product}}, standing relaxed in {{setting}}, framed from mid-thigh up, product clearly visible and centred, soft natural light, clean uncluttered background. Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'col-flat', person: '', kind: 'collections', name: 'Still life', ref: '/kit/refs/ugc-table.jpg', aspect: '1:1', product: 'required',
    prompt: `Collection thumbnail still life for {{brand}}: {{product}} on a warm wooden table, soft window light, a ceramic cup and linen napkin softly out of focus behind. Product centred and sharp, exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-mirror', person: 'a woman in her 30s', kind: 'ugc', name: 'Mirror selfie', ref: '/kit/refs/ugc-mirror.jpg', aspect: '4:5', product: 'required',
    prompt: `Mirror selfie taken by {{person}} in a cosy living room in {{setting}}, phone held up covering part of the face, wearing {{product}}, full outfit visible, a sofa, framed photos and a warm lamp behind. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-garden', person: 'a woman in her 40s', kind: 'ugc', name: 'Garden', ref: '/kit/refs/ugc-garden.jpg', aspect: '4:5', product: 'required',
    prompt: `Full-length photo of {{person}} standing in a sunny back garden in {{setting}}, smiling at the camera, wearing {{product}}, hydrangeas and a wooden fence behind, lawn in front, taken by a friend. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-outdoor', person: 'a man in his 40s', kind: 'ugc', name: 'Out & about', ref: '/kit/refs/ugc-outdoor.jpg', aspect: '4:5', product: 'required',
    prompt: `Candid waist-up photo of {{person}} outdoors at a golf club terrace or park in {{setting}}, relaxed smile, wearing {{product}}, soft afternoon sun, background softly blurred. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-hand', person: '', kind: 'ugc', name: 'In hand', ref: '/kit/refs/ugc-hand.jpg', aspect: '4:5', product: 'required',
    prompt: `Close-up photo of a hand holding {{product}} up to the camera in a bright neutral living room in {{setting}}, beige sofa softly blurred behind, a thin gold ring on one finger. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-hold', person: 'a woman in her 30s', kind: 'ugc', name: 'Show & tell', ref: '/kit/refs/ugc-hold.jpg', aspect: '4:5', product: 'required',
    prompt: `Photo of {{person}} in a chunky knit sweater holding {{product}} in front of their chest to show it, face cropped out above the chin, bright home with a plant and wooden floor in {{setting}}. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-feet', person: '', kind: 'ugc', name: 'Feet up', ref: '/kit/refs/ugc-feet.jpg', aspect: '4:5', product: 'required',
    prompt: `Point-of-view photo looking down at crossed legs resting on a weathered wooden deck in a garden in {{setting}}, wearing {{product}}, a wicker chair and a terracotta plant pot behind, a thin gold anklet. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-table', person: '', kind: 'ugc', name: 'On the table', ref: '/kit/refs/ugc-table.jpg', aspect: '4:5', product: 'required',
    prompt: `Photo of {{product}} just unboxed and placed on a rustic wooden kitchen table in {{setting}}, ceramic jars and a linen runner behind, soft window light, slightly angled. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
  {
    id: 'ugc-home', person: '', kind: 'ugc', name: 'In the home', ref: '/kit/refs/ugc-wall.jpg', aspect: '4:5', product: 'required',
    prompt: `Photo of {{product}} in place in a calm Scandinavian-style living room in {{setting}}, white walls, a wooden sideboard with design magazines and a mug, a plant, soft daylight, taken from a slight angle. ${UGC_LOOK} Keep the product exactly as in the reference image. ${NO_TEXT}`,
  },
];

export function sectionByKey(key) {
  const base = String(key || '').split(':')[0];
  if (base === CAMPAIGN_SECTION.key) return CAMPAIGN_SECTION;
  if (base === REVIEWS_SECTION.key) return REVIEWS_SECTION;
  return SECTIONS.find((s) => s.key === base) || null;
}

export function presetById(id) {
  return IMAGE_PRESETS.find((p) => p.id === id) || null;
}

function promptId(kind, id) {
  return `${kind}:${id}`;
}

export function defaultPrompt(id) {
  if (id === RULES_ID) return DEFAULT_RULES;
  const [kind, key] = String(id).split(':');
  if (kind === 'page') return sectionByKey(key)?.prompt || null;
  if (kind === 'image') return presetById(key)?.prompt || null;
  return null;
}

export function getPrompt(db, id) {
  const row = db.prepare('SELECT body FROM kit_prompts WHERE id = ?').get(id);
  return row?.body || defaultPrompt(id) || '';
}

export function savePrompt(db, id, body) {
  const fallback = defaultPrompt(id);
  if (fallback == null) throw new Error('Unknown prompt.');
  const text = String(body ?? '').trim();
  if (!text || text === fallback.trim()) {
    db.prepare('DELETE FROM kit_prompts WHERE id = ?').run(id);
    return { id, body: fallback, edited: false };
  }
  if (text.length > 20000) throw new Error('Prompt is too long.');
  db.prepare(`INSERT INTO kit_prompts (id, body, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`).run(id, text, now());
  return { id, body: text, edited: true };
}

export function listPrompts(db) {
  const edited = new Map(db.prepare('SELECT id, body FROM kit_prompts').all().map((r) => [r.id, r.body]));
  const item = (id, title, group) => ({ id, title, group, body: edited.get(id) || defaultPrompt(id), default: defaultPrompt(id), edited: edited.has(id) });
  return [
    item(RULES_ID, 'House rules', 'rules'),
    ...SECTIONS.map((s) => item(promptId('page', s.key), s.title, 'page')),
    item(promptId('page', CAMPAIGN_SECTION.key), CAMPAIGN_SECTION.title, 'page'),
    item(promptId('page', REVIEWS_SECTION.key), REVIEWS_SECTION.title, 'page'),
    ...IMAGE_PRESETS.map((p) => item(promptId('image', p.id), p.name, `image:${p.kind}`)),
  ];
}

/** Fill {{placeholders}}. Unknown placeholders are removed so nothing leaks. */
export function fill(template, values) {
  return String(template || '')
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_, name) => {
      const v = values[name.toLowerCase()];
      return v == null ? '' : String(v);
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const PAGE_PLACEHOLDERS = ['brand', 'domain', 'countries', 'niche', 'audience', 'tone', 'story', 'products', 'season', 'note', 'today', 'dealing_with', 'spelling'];
export const IMAGE_PLACEHOLDERS = ['product', 'person', 'setting', 'season_look', 'brand', 'niche'];
