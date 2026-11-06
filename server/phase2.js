// Seams for the next phase. They describe the work and return no images,
// crops, or scored copy. Callers must not treat these as finished assets.

function seam(name, detail) {
  return {
    implemented: false,
    phase: 2,
    seam: name,
    status: 'not_implemented',
    detail,
  };
}

export function curateImages() {
  return seam(
    'image_curation',
    'Pick the best reference image, a small 360 of one in-stock variant, a detail set, and auto-crop to the chosen aspect ratio.',
  );
}

export function generateImages() {
  return seam(
    'image_generation',
    'Gemini image generation, a vision QA pass, and auto-regenerate are not run in this phase.',
  );
}

export function selectBestCopy() {
  return seam(
    'copy_selection',
    'Best-of-N title and description selection is not run in this phase.',
  );
}
