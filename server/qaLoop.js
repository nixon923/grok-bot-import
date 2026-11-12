export const FACE_CROP_REASON = 'Face is visible. The prompt crops it out.';

export function faceShouldBeHidden(prompt) {
  const text = String(prompt || '').toLowerCase();
  return /eyes and nose never visible|face half cropped|cropped out of frame|no face/.test(text);
}

export function qaDecision(raw, { faceShouldBeCropped = false } = {}) {
  const checks = raw || {};
  const reasons = [];
  if (!checks.colour_preserved) reasons.push('Garment colour changed.');
  if (!checks.cut_preserved) reasons.push('Garment cut changed.');
  if (!checks.texture_preserved) reasons.push('Garment texture changed.');
  if (checks.extra_limbs) reasons.push('Extra limb.');
  if (checks.missing_limbs) reasons.push('Missing limb.');
  if (checks.bad_fingers) reasons.push('Unnatural fingers.');
  if (faceShouldBeCropped && checks.face_visible) reasons.push(FACE_CROP_REASON);
  if (checks.text) reasons.push('Text in the image.');
  if (checks.logos) reasons.push('Logo in the image.');
  if (checks.watermarks) reasons.push('Watermark.');
  if (!checks.product_in_frame) reasons.push('Product is not fully in frame.');
  return { pass: reasons.length === 0, reasons, checks };
}

// One generation plus at most one regeneration. A visible face is cropped later, never regenerated.
export async function runQaLoop({ generate, review, prompt, maxRetries = 1, faceShouldBeCropped = false }) {
  const attempts = [];
  let notes = [];
  let crop = '';
  let lastImage = null;
  const retries = Math.max(0, Math.min(1, Number(maxRetries) || 0));
  const cropFaces = Boolean(faceShouldBeCropped) || faceShouldBeHidden(prompt);
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const promptUsed = notes.length
      ? `${prompt}\n\nPrevious attempt failed. Fix only these problems and do not change the garment: ${notes.join(' ')}`
      : prompt;
    const image = await generate(promptUsed, attempt);
    lastImage = image;
    const reviewed = await review(image, attempt);
    const decision = reviewed?.pass != null && Array.isArray(reviewed.reasons)
      ? reviewed
      : qaDecision(reviewed, { faceShouldBeCropped: cropFaces });
    const hard = (decision.reasons || []).filter((reason) => reason !== FACE_CROP_REASON);
    if ((decision.reasons || []).includes(FACE_CROP_REASON)) crop = 'top';
    const pass = hard.length === 0;
    attempts.push({
      attempt,
      prompt_used: promptUsed,
      pass,
      reasons: decision.reasons,
    });
    if (pass) {
      if (crop) console.error(`Vision QA crop, no regeneration, attempt ${attempt + 1}: ${FACE_CROP_REASON}`);
      return { status: 'passed', attempts, image, reasons: [], crop };
    }
    notes = hard.length ? hard : ['Vision QA failed.'];
    console.error(`Vision QA rejected attempt ${attempt + 1}: ${notes.join(' ')}`);
  }
  return { status: 'needs_review', attempts, image: lastImage, reasons: notes, crop };
}
