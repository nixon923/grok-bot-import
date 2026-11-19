// Owner prompt text, seeded verbatim. Bags and shoes were not supplied.
// Those four categories are placeholders the owner replaces in Prompts.

const WOMEN_CLOTHING_BASE = `Create a [SIZE] ultra-realistic luxury lifestyle fashion photo. Ignore the reference's background, lighting, and pose entirely — build a new scene from scratch, keeping only the garment's true color, cut, and texture. Do not alter the garment's color, cut, silhouette, or texture in any way.

Model: Caucasian woman, mid-40s to mid-50s, natural elegant build. Facing the camera front-on, weight shifted onto one leg, shoulders relaxed, one hand casually in a pocket, natural and candid like a luxury fashion campaign, never stiff. Give her a simple, complete outfit that matches the product, always including well-fitted trousers or jeans below the garment. If it's a jacket or outer layer, wear a plain contrasting top underneath so the garment pops.

Framing: model centered in frame. Frame starts at the lips (eyes and nose never visible) and ends just below the garment's hem, with her trousers just visible. The garment fills 85–95% of the frame width, entire product visible. Camera at chest height, close to the model.

Style the garment as intended to be worn — properly fitted or intentionally relaxed per its cut, sleeves sitting naturally, collar sitting correctly, fabric falling with realistic weight and drape, not stiff or flat.

[BACKGROUND]

Camera: shot on an 85mm lens at f/1.2 — extreme shallow depth of field, only the model and garment in sharp focus.

Lighting: soft natural light from the upper-left falling on the model, gentle shadow, so the garment is the sharpest, richest-colored part of the image.

Product must remain the dominant, clearly readable focus of the frame — do not alter the garment itself. No text, no watermarks, no added logos.`;

const WOMEN_BOTTOM_BASE = `Create a [SIZE] ultra-realistic editorial fashion photo. Ignore the reference's background, lighting, and pose entirely — build a new scene from scratch, keeping only the garment's true color, cut, and texture. Do not alter the garment's color, cut, silhouette, or texture in any way.

Model: Caucasian woman, mid-40s to mid-50s, natural elegant build, warm approachable presence, facing the camera directly — front-on, not a side profile — face half cropped out of frame or turned slightly away. Pose like a major fashion brand campaign.

Crop tight to the garment, make sure the entire product is visible: frame from the waist down, showing the full length of the garment.

Style the garment as intended to be worn. fabric falling with realistic weight and drape, not stiff or flat. Product must remain the dominant, clearly readable focus of the frame — do not alter the garment itself.

Soft cinematic light from the upper-left, gentle natural shadow. Background: if the garment is a dark color, use a light beige or ivory silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, airy and refined. If the garment is a light color, use a gray silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, moody and refined. Either way — think Ralph Lauren Purple Label or Loro Piana campaign backdrops, never flat or matte. Luxurious, minimal, elevated tone. No text, no watermarks, no added logos.`;

const MEN_CLOTHING_BASE = `Create a [SIZE] ultra-realistic editorial fashion photo. Ignore the reference's background, lighting, and pose entirely — build a new scene from scratch, keeping only the garment's true color, cut, and texture. Do not alter the garment's color, cut, silhouette, or texture in any way.

Model: Caucasian man, mid-40s to mid-50s, naturally fit build, confident approachable presence, facing the camera directly — front-on, not a side profile — face half cropped out of frame or turned slightly away. Pose like a major fashion brand campaign. Include all relevant body parts, like hands and lower half body if non is present in source image.

Crop tight to the garment make sure the entire product is visible, show the full length of the garment or the full body if needed.

Style the garment as intended to be worn, fabric falling with realistic weight and drape, not stiff or flat. Product must remain the dominant, clearly readable focus of the frame — do not alter the garment itself.

Soft cinematic light from the upper-left, gentle natural shadow. Background: if the garment is a dark color, use a light beige or ivory silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, airy and refined. If the garment is a light color, use a  gray silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, moody and refined. Either way — think Ralph Lauren Purple Label or Loro Piana campaign backdrops, never flat or matte. Luxurious, minimal, elevated tone. No text, no watermarks, no added logos.`;

const MEN_BOTTOM_BASE = `Create a [SIZE] ultra-realistic editorial fashion photo. Ignore the reference's background, lighting, and pose entirely — build a new scene from scratch, keeping only the garment's true color, cut, and texture. Do not alter the garment's color, cut, silhouette, or texture in any way.

Model: Caucasian man, mid-40s to mid-50s, naturally fit build, confident approachable presence, facing the camera directly — front-on, not a side profile — face half cropped out of frame or turned slightly away. Pose like a major fashion brand campaign. Make sure to have all body parts there, the arm, feet and lower body if there are none in source image, still cropped from lower half body.

Crop tight to the garment, make sure the entire product is visible: frame from the waist down, showing the full length of the garment.

Style the garment as intended to be worn. fabric falling with realistic weight and drape, not stiff or flat. Product must remain the dominant, clearly readable focus of the frame — do not alter the garment itself.

Soft cinematic light from the upper-left, gentle natural shadow. Background: if the garment is a dark color, use a light beige or ivory silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, airy and refined. If the garment is a light color, use a gray silk-toned draped fabric backdrop, soft flowing folds, subtle sheen, moody and refined. Either way — think Ralph Lauren Purple Label or Loro Piana campaign backdrops, never flat or matte. Luxurious, minimal, elevated tone. No text, no watermarks, no added logos.`;

const MISC_BASE = `Ultra-realistic ecommerce product photograph shot in an "as seen on TV" high-converting style, showing this product actively in use in a real, everyday setting that makes immediate sense for its function. Extreme close-up composition, but framed so the entire product is visible within the shot — no cropping off any part of it. Camera positioned close and low, as if shot with a 35mm lens, creating an intimate, hands-on perspective that pulls the viewer into the moment of use. Natural, bright lighting (soft daylight or warm indoor light) that makes the product look tactile, clean, and desirable, with realistic shadows and reflections grounding it in the scene. Background softly out of focus but clearly readable as a real-world environment relevant to the product's use — not a studio backdrop. Composition should feel candid and authentic rather than staged, like a satisfied customer caught mid-use, while still being polished enough for a professional ecom product page. Vivid but natural color grading, crisp focus on the product, shallow depth of field on the background. No text, no logos, no watermarks, no graphic overlays.`;

function placeholderBase(path, noun) {
  return `[PLACEHOLDER — the owner will replace this ${path} prompt. Do not treat this text as a finished creative.]

Create a [SIZE] ultra-realistic luxury lifestyle fashion photo of this ${noun}. Ignore the reference's background, lighting, and pose entirely — build a new scene from scratch, keeping only the product's true color, cut, and texture. Do not alter the product's color, cut, silhouette, or texture in any way.

[BACKGROUND]

This ${path} prompt is a placeholder in the same shape as Women Clothing: a [SIZE] slot and a [BACKGROUND] slot. Replace both before generating images. No text, no watermarks, no added logos.`;
}

function placeholderBackground(path) {
  return `[PLACEHOLDER BACKGROUND — replace this ${path} scene.]
Background: not written yet. Paste the real location here. Until then there is no finished scene. No text, no people, no logos.`;
}

const WOMEN_BACKGROUNDS = [
  {
    id: 'bg_women_clothing_fall_blur',
    name: 'Fall Blur',
    body: 'Background: she stands on a wide sidewalk in an upscale shopping neighborhood in late autumn, with pale stone and cream shopfronts stretching far behind her along the sidewalk. Extremely blurred into soft creamy bokeh — soft pale stone and cream tones, with a few warm glowing lights from shop windows melted into soft circles. Soft overcast late-autumn daylight, light and airy, balanced exposure, gentle cinematic contrast. Looks like a real photograph from a luxury lifestyle brand campaign. She is on the sidewalk, never in the road. No cars, no road, no people, no signs, no text, no readable details.',
  },
  {
    id: 'bg_women_clothing_cafe',
    name: 'Cafe',
    body: "Background: she stands on the sidewalk outside a charming upscale neighborhood café, with the café's cream-painted facade and large windows far behind her. Extremely blurred into soft creamy bokeh — light cream and soft white tones, with a few warm glowing pendant lights from inside the windows melted into soft circles. Soft, bright daylight, light and airy, balanced exposure. Looks like a real photograph from a luxury lifestyle brand campaign. No text, no signs, no chalkboards, no logos, no people, no cars, no readable chairs or tables — only soft shapes and light.",
  },
  {
    id: 'bg_women_clothing_indoor_shop',
    name: 'Indoor Shop',
    body: 'Background: she stands inside a minimalist Scandinavian clothing boutique, with the store interior far behind her — white walls, pale oak shelving with neatly folded clothes, a slim clothing rail, and large windows letting in soft daylight. Extremely blurred into soft creamy bokeh — warm white, pale oak, and soft neutral tones melted into smooth shapes. Bright, calm, airy natural daylight, balanced exposure. Looks like a real photograph from a luxury lifestyle brand campaign. No text, no signs, no logos, no mannequins, no people, no readable details.',
  },
  {
    id: 'bg_women_clothing_harbor',
    name: 'Harbor',
    body: 'Background: she stands on a waterfront promenade at an upscale yacht harbor, with the water and moored white yachts far behind her. Extremely blurred into soft creamy bokeh — soft blue water, pale sky, white hull shapes, and small sparkling highlights on the water melted into smooth tone. Soft, bright late-afternoon light, fresh and airy, balanced exposure, gentle cinematic contrast. Looks like a real photograph from a luxury brand campaign. No railings, no benches, no buildings, no skyline, no people, no signs, no readable details.',
  },
];

function placeholderCategory(path, label, noun, order) {
  const slug = path.toLowerCase().replaceAll('>', '_');
  return {
    path,
    label,
    base_prompt: placeholderBase(path, noun),
    placeholder: true,
    sort_order: order,
    backgrounds: [
      {
        id: `bg_${slug}_placeholder`,
        name: 'Placeholder',
        body: placeholderBackground(path),
      },
    ],
  };
}

export const IMAGE_LIBRARY_SEED = [
  {
    path: 'WOMEN>CLOTHING',
    label: 'Women clothing',
    base_prompt: WOMEN_CLOTHING_BASE,
    placeholder: false,
    sort_order: 0,
    backgrounds: WOMEN_BACKGROUNDS,
  },
  {
    path: 'WOMEN>BOTTOMS',
    label: 'Women bottoms',
    base_prompt: WOMEN_BOTTOM_BASE,
    placeholder: false,
    sort_order: 1,
    backgrounds: [],
  },
  placeholderCategory('WOMEN>BAGS', 'Women bags', 'bag', 2),
  placeholderCategory('WOMEN>SHOES', 'Women shoes', 'pair of shoes', 3),
  {
    path: 'MEN>CLOTHING',
    label: 'Men clothing',
    base_prompt: MEN_CLOTHING_BASE,
    placeholder: false,
    sort_order: 4,
    backgrounds: [],
  },
  {
    path: 'MEN>BOTTOMS',
    label: 'Men bottoms',
    base_prompt: MEN_BOTTOM_BASE,
    placeholder: false,
    sort_order: 5,
    backgrounds: [],
  },
  placeholderCategory('MEN>BAGS', 'Men bags', 'bag', 6),
  placeholderCategory('MEN>SHOES', 'Men shoes', 'pair of shoes', 7),
  {
    path: 'MISC>ALL',
    label: 'Misc',
    base_prompt: MISC_BASE,
    placeholder: false,
    sort_order: 8,
    backgrounds: [],
  },
];
