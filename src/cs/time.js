// Snooze / send-later presets. "Tomorrow 9:00" is in the store's timezone.
function offsetMs(timeZone, ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return Date.UTC(parts.year, Number(parts.month) - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
}

// ISO string for 09:00 (default) tomorrow, wall-clock in `timeZone`.
export function tomorrowAt(timeZone = 'America/Vancouver', hour = 9, from = Date.now()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(from + 86400000));
  const guess = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
  let result = guess - offsetMs(timeZone, guess);
  result = guess - offsetMs(timeZone, result); // second pass settles DST edges
  return new Date(result).toISOString();
}

export const inHours = (hours, from = Date.now()) => new Date(from + hours * 3600000).toISOString();
export const inDays = (days, from = Date.now()) => new Date(from + days * 86400000).toISOString();

// <input type="datetime-local"> value -> ISO (browser local time).
export function localInputToIso(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

export function whenLabel(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}
