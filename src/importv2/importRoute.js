export function importRouteFromHash(hash) {
  const parts = String(hash || '').replace(/^#/, '').split('/').filter(Boolean);
  const tab = parts[1] === 'progress' ? 'progress' : 'review';
  const jobId = parts[0] === 'imports' ? (parts[2] || '') : '';
  return { tab, jobId };
}

export function importHash(tab, jobId) {
  return `#imports/${tab === 'progress' ? 'progress' : 'review'}${jobId ? `/${jobId}` : ''}`;
}
