export function parseAspect(ratio) {
  const match = String(ratio || '1:1').trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
  if (!match) return 1;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return 1;
  return width / height;
}

// Pixel rectangle to keep. The output is that rectangle, never a padded frame.
export function cropRect({ width, height, aspect, focus }) {
  const target = parseAspect(aspect);
  const frameW = Math.max(1, Math.round(Number(width) || 1));
  const frameH = Math.max(1, Math.round(Number(height) || 1));
  let cropW;
  let cropH;
  if (frameW / frameH > target) {
    cropH = frameH;
    cropW = Math.max(1, Math.min(frameW, Math.round(frameH * target)));
  } else {
    cropW = frameW;
    cropH = Math.max(1, Math.min(frameH, Math.round(frameW / target)));
  }
  let centerX = frameW / 2;
  let centerY = frameH / 2;
  if (focus && Number.isFinite(Number(focus.x)) && Number.isFinite(Number(focus.w))) {
    centerX = (Number(focus.x) + Number(focus.w) / 2) * frameW;
    centerY = (Number(focus.y) + Number(focus.h) / 2) * frameH;
  }
  let left = Math.round(centerX - cropW / 2);
  let top = Math.round(centerY - cropH / 2);
  left = Math.max(0, Math.min(left, frameW - cropW));
  top = Math.max(0, Math.min(top, frameH - cropH));
  return {
    left,
    top,
    width: cropW,
    height: cropH,
    source_width: frameW,
    source_height: frameH,
  };
}
