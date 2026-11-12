// Five background presets for generated photos. Stored as the key on a shop
// (default) or on a queue job (override). Anything else falls back to the
// prompt-library background by name, as before.
export const BACKGROUNDS = [
  { key: 'studio-white', label: 'Studio white', line: 'Seamless pure white studio backdrop, soft even lighting, no props.' },
  { key: 'studio-grey', label: 'Studio grey', line: 'Seamless light grey studio backdrop, soft directional light, no props.' },
  { key: 'street', label: 'Street', line: 'Outdoor city street in daylight, background softly blurred.' },
  { key: 'indoor', label: 'Indoor lifestyle', line: 'Bright modern interior with natural window light, background softly blurred.' },
  { key: 'original', label: 'Original', line: 'Keep the same background as the reference photo.' },
];

export function backgroundPreset(key) {
  return BACKGROUNDS.find((item) => item.key === key) || null;
}

export function withBackground(prompt, key) {
  const preset = backgroundPreset(key);
  if (!preset) return String(prompt || '');
  return `${String(prompt || '').trim()}\n\nBackground: ${preset.line}`;
}

// Wrap a Kie client so every prompt carries the chosen background preset.
export function kieWithBackground(kie, key) {
  if (!kie || !backgroundPreset(key)) return kie;
  return { ...kie, generateImage: (args = {}) => kie.generateImage({ ...args, prompt: withBackground(args.prompt, key) }) };
}
