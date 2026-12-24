// R95: hash → section. Empty and unknown hashes open the Command Center home.
<<<<<<< HEAD
export const SECTIONS = ['progress', 'imports', 'picks', 'catalog', 'mine', 'spy', 'finds', 'meta', 'ads', 'tracking', 'labels', 'lookup', 'pnl', 'command', 'attribution', 'support', 'support-settings', 'prompts', 'copy', 'settings'];
=======
export const SECTIONS = ['progress', 'imports', 'picks', 'catalog', 'mine', 'spy', 'finds', 'meta', 'ads', 'tracking', 'labels', 'lookup', 'pnl', 'command', 'pulse', 'attribution', 'support', 'support-settings', 'prompts', 'copy', 'settings'];
>>>>>>> github/live-dashboard
export const HOME_SECTION = 'command';

export function hashParts(hash) {
  return String(hash || '').replace('#', '').toLowerCase().split('/').filter(Boolean);
}

export function resolveSection(hash) {
  const first = hashParts(hash)[0] || HOME_SECTION;
  if (first === 'queue') return 'imports';
  if (first === 'overview') return 'progress';
  return SECTIONS.includes(first) ? first : HOME_SECTION;
}

// R95: quick-access "new stuff" dots. Opening a section stamps home.seen.<section>.
export const QUICK_SECTIONS = ['picks', 'imports', 'support', 'attribution'];

export function markSectionSeen(section, now = new Date()) {
  if (!QUICK_SECTIONS.includes(section)) return;
  try { localStorage.setItem(`home.seen.${section}`, now.toISOString()); } catch { /* private mode */ }
}

export function sectionSeenAt(section) {
  try { return localStorage.getItem(`home.seen.${section}`) || null; } catch { return null; }
}

/** Dot when something is waiting that arrived after the last visit (first visit: anything waiting). */
export function hasNew(latestAt, seenAt) {
  if (!latestAt) return false;
  if (!seenAt) return true;
  return Date.parse(latestAt) > Date.parse(seenAt);
}
