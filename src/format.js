export function money(symbol, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${symbol || ''}${n.toFixed(2)}`;
}

export function when(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
